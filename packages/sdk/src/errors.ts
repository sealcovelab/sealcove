/** Every failure the SDK raises: HTTP errors carry the status and the server's `error` message; local guard failures use status 0. */
export class SealCoveError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(status ? `${status}: ${message}` : message);
    this.name = "SealCoveError";
    this.status = status;
    this.body = body;
  }

  /** The bare message without the status prefix. */
  get serverMessage(): string {
    return this.message.replace(/^\d+: /, "");
  }
}
