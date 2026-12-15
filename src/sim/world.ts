// A deterministic stand-in for MongoDB + S3 + SQS + the mobile uploader.
// The MCP server talks to this through the same shapes a real adapter would return,
// so swapping in real AWS/Mongo clients changes the adapter, not the loop.

export type CaptureStatus = 'uploading' | 'uploaded' | 'processing' | 'completed' | 'failed';

/** What the processing worker will do with this capture when it runs. Hidden from the agent. */
type ProcessingOutcome = 'ok' | 'corrupt';

interface CaptureRecord {
  id: string;
  project: string;
  status: CaptureStatus;
  hoursSinceUpdate: number;
  requeueCount: number;
  escalated: boolean;
  escalationNote?: string;
  s3Key: string;
  s3Exists: boolean;
  sizeBytes: number;
  uploadedBytes: number;
  /** Bytes the device adds per tick; 0 means the upload is dead. */
  uploadRatePerTick: number;
  deviceLastSeenHours: number;
  dlq: { present: boolean; reason?: string };
  processingOutcome: ProcessingOutcome;
}

export interface SlackMessage {
  channel: string;
  captureId: string;
  text: string;
}

const STUCK_AFTER_HOURS = 8;

function seed(): CaptureRecord[] {
  return [
    {
      id: 'CAP-101', project: 'Hyderabad Tower B', status: 'failed', hoursSinceUpdate: 11,
      requeueCount: 0, escalated: false, s3Key: 'captures/CAP-101/video.mp4', s3Exists: true,
      sizeBytes: 2_400_000_000, uploadedBytes: 2_400_000_000, uploadRatePerTick: 0,
      deviceLastSeenHours: 2, dlq: { present: true, reason: 'worker_timeout' }, processingOutcome: 'ok',
    },
    {
      id: 'CAP-102', project: 'Gachibowli Metro Depot', status: 'uploading', hoursSinceUpdate: 52,
      requeueCount: 0, escalated: false, s3Key: 'captures/CAP-102/video.mp4', s3Exists: false,
      sizeBytes: 3_100_000_000, uploadedBytes: 1_054_000_000, uploadRatePerTick: 0,
      deviceLastSeenHours: 52, dlq: { present: false }, processingOutcome: 'ok',
    },
    {
      id: 'CAP-103', project: 'Hyderabad Tower B', status: 'failed', hoursSinceUpdate: 14,
      requeueCount: 0, escalated: false, s3Key: 'captures/CAP-103/video.mp4', s3Exists: true,
      sizeBytes: 1_800_000_000, uploadedBytes: 1_800_000_000, uploadRatePerTick: 0,
      deviceLastSeenHours: 1, dlq: { present: true, reason: 'worker_timeout' }, processingOutcome: 'corrupt',
    },
    {
      id: 'CAP-104', project: 'Kokapet Villas', status: 'uploading', hoursSinceUpdate: 9,
      requeueCount: 0, escalated: false, s3Key: 'captures/CAP-104/video.mp4', s3Exists: false,
      sizeBytes: 4_000_000_000, uploadedBytes: 2_200_000_000, uploadRatePerTick: 1_000_000_000,
      deviceLastSeenHours: 0, dlq: { present: false }, processingOutcome: 'ok',
    },
    {
      id: 'CAP-105', project: 'Gachibowli Metro Depot', status: 'uploaded', hoursSinceUpdate: 19,
      requeueCount: 0, escalated: false, s3Key: 'captures/CAP-105/video.mp4', s3Exists: true,
      sizeBytes: 900_000_000, uploadedBytes: 900_000_000, uploadRatePerTick: 0,
      deviceLastSeenHours: 3, dlq: { present: false }, processingOutcome: 'ok',
    },
  ];
}

export class CaptureNotFoundError extends Error {
  constructor(id: string) {
    super(`Capture ${id} not found`);
    this.name = 'CaptureNotFoundError';
  }
}

export class World {
  private captures = new Map<string, CaptureRecord>();
  readonly slackOutbox: SlackMessage[] = [];
  /** uploadedBytes as of the previous tick, so progress reads are idempotent. */
  private bytesAtLastTick = new Map<string, number>();

  constructor(records: CaptureRecord[] = seed()) {
    for (const r of records) this.captures.set(r.id, structuredClone(r));
  }

  private mustGet(id: string): CaptureRecord {
    const c = this.captures.get(id);
    if (!c) throw new CaptureNotFoundError(id);
    return c;
  }

  listStuck() {
    return [...this.captures.values()]
      .filter((c) => c.status !== 'completed' && !c.escalated && c.hoursSinceUpdate >= STUCK_AFTER_HOURS)
      .map((c) => ({ id: c.id, project: c.project, status: c.status, hoursSinceUpdate: c.hoursSinceUpdate }));
  }

  getCapture(id: string) {
    const c = this.mustGet(id);
    return {
      id: c.id, project: c.project, status: c.status, hoursSinceUpdate: c.hoursSinceUpdate,
      requeueCount: c.requeueCount, escalated: c.escalated, deviceLastSeenHours: c.deviceLastSeenHours,
    };
  }

  checkS3(id: string) {
    const c = this.mustGet(id);
    return c.s3Exists
      ? { key: c.s3Key, exists: true, sizeBytes: c.sizeBytes }
      : { key: c.s3Key, exists: false };
  }

  checkDlq(id: string) {
    const c = this.mustGet(id);
    return c.dlq.present ? { present: true, reason: c.dlq.reason } : { present: false };
  }

  /** Read-only, so the agent and the verifier can both look without disturbing each other. */
  getUploadProgress(id: string) {
    const c = this.mustGet(id);
    const previous = this.bytesAtLastTick.get(id);
    return {
      uploadedBytes: c.uploadedBytes,
      sizeBytes: c.sizeBytes,
      percent: Math.round((c.uploadedBytes / c.sizeBytes) * 100),
      bytesPerHourRecent: c.uploadRatePerTick,
      bytesMovedLastHour: previous === undefined ? null : c.uploadedBytes - previous,
    };
  }

  requeue(id: string) {
    const c = this.mustGet(id);
    if (!c.s3Exists) return { accepted: false, reason: 'source file missing in S3' };
    c.requeueCount += 1;
    c.status = 'processing';
    c.dlq = { present: false };
    c.hoursSinceUpdate = STUCK_AFTER_HOURS; // still counts as stuck until the worker finishes
    return { accepted: true, requeueCount: c.requeueCount };
  }

  escalate(id: string, note: string) {
    const c = this.mustGet(id);
    c.escalated = true;
    c.escalationNote = note;
    const msg: SlackMessage = { channel: '#capture-alerts', captureId: id, text: note };
    this.slackOutbox.push(msg);
    return { posted: true, channel: msg.channel };
  }

  /** Simulates the passage of time: workers run, uploads move, clocks age. */
  advance() {
    for (const c of this.captures.values()) {
      this.bytesAtLastTick.set(c.id, c.uploadedBytes);
      if (c.status === 'processing') {
        if (c.processingOutcome === 'ok') {
          c.status = 'completed';
        } else {
          c.status = 'failed';
          c.dlq = { present: true, reason: 'corrupt_video_container' };
        }
      }
      if (c.status === 'uploading' && c.uploadRatePerTick > 0) {
        c.uploadedBytes = Math.min(c.sizeBytes, c.uploadedBytes + c.uploadRatePerTick);
        if (c.uploadedBytes === c.sizeBytes) {
          c.s3Exists = true;
          c.status = 'completed';
        }
      }
      if (c.status !== 'completed') c.hoursSinceUpdate += 1;
    }
  }
}
