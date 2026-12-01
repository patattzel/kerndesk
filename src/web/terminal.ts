import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { Pty, KernelHandle } from "unkernel/web";
import "@xterm/xterm/css/xterm.css";

export function createTerminal(container: HTMLElement) {
  const term = new Terminal({
    fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, monospace',
    fontSize: 12,
    lineHeight: 1.25,
    convertEol: true,
    cursorBlink: true,
    theme: {
      background: "#16161e",
      foreground: "#c0caf5",
      cursor: "#7dcfff",
      selectionBackground: "#33467c",
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#a9b1d6",
      brightBlack: "#414868",
      brightRed: "#f7768e",
      brightGreen: "#9ece6a",
      brightYellow: "#e0af68",
      brightBlue: "#7aa2f7",
      brightMagenta: "#bb9af7",
      brightCyan: "#7dcfff",
      brightWhite: "#c0caf5",
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  let shell: Pty | undefined;
  term.onData(data => void shell?.write(data).catch(() => {}));
  term.onResize(({ cols, rows }) => shell?.resize(cols, rows));
  const refit = () => {
    try {
      if (container.clientHeight > 0 && container.clientWidth > 0) {
        fit.fit();
        term.scrollToBottom();
      }
    } catch {
      // ignore hidden container fit errors
    }
  };
  new ResizeObserver(refit).observe(container);

  async function read(stream: ReadableStream<Uint8Array>) {
    for await (const chunk of stream) term.write(chunk);
  }

  return {
    read,
    reset: () => term.reset(),
    line: (message: string) => {
      term.writeln(message);
      term.scrollToBottom();
    },
    fit: refit,
    async connect(vm: KernelHandle) {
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
