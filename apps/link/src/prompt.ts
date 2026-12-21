// Terminal input for sign-in: a line, or a secret read without echo.
import { createInterface } from "node:readline";

export function ask(question: string, options: { secret?: boolean } = {}): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY) throw new Error("This needs a terminal to type in.");
  return new Promise((resolve) => {
    const rl = createInterface({ input, output, terminal: true });
    if (options.secret) {
      // Print the question, then swallow the echo of what is typed.
      const write = (rl as unknown as { _writeToOutput?: (text: string) => void })._writeToOutput;
      (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (text: string) => {
        if (text.startsWith(question)) write?.call(rl, question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (options.secret) output.write("\n");
      resolve(answer);
    });
  });
}
