import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { Pty, WorkerKernel } from "unkernel/web";
import "@xterm/xterm/css/xterm.css";

export function createTerminal(container: HTMLElement) {
  const term = new Terminal({
    fontFamily: "monospace", fontSize: 14, convertEol: true,
    theme: { background: "#121b20", foreground: "#e7efed" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  let shell: Pty | undefined;
  term.onData(data => void shell?.write(data).catch(() => {}));
  term.onResize(({ cols, rows }) => shell?.resize(cols, rows));
  new ResizeObserver(() => fit.fit()).observe(container);

  async function read(stream: ReadableStream<Uint8Array>) {
    for await (const chunk of stream) term.write(chunk);
  }

  return {
    read,
    reset: () => term.reset(),
    line: (message: string) => term.writeln(message),
    fit: () => fit.fit(),
    async connect(vm: WorkerKernel) {
      const pty = await vm.spawn(undefined, undefined, { cols: term.cols, rows: term.rows });
      shell = pty;
      try {
        await Promise.all([read(pty.output), pty.ended]);
      } finally {
        if (shell === pty) shell = undefined;
      }
    },
  };
}
