/** An error raised in the browser whose message is written for the user: `describeError` shows it as it is. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}
