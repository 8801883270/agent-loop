// Structured, human-readable event log. In production this would be pino -> SigNoz;
// for a live demo, readable lines on stdout are the point.
type Level = 'info' | 'warn' | 'error';

const ICON: Record<string, string> = {
  round: '◆', trigger: '⏰', tool: '→', blocked: '⛔', verify: '✓', reject: '✗', memory: '✎', stop: '■', model: '◇',
};

export function log(event: string, message: string, level: Level = 'info', data?: unknown): void {
  const icon = ICON[event] ?? '·';
  const line = `${new Date().toISOString().slice(11, 19)} ${icon} [${event}] ${message}`;
  const out = level === 'info' ? process.stdout : process.stderr;
  out.write(data === undefined ? `${line}\n` : `${line} ${JSON.stringify(data)}\n`);
}
