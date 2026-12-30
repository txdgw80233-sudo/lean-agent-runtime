/**
 * Zero-dependency WHATWG ReadableStream Server-Sent Events (SSE) parser.
 * Handles arbitrary UTF-8 multi-byte chunk boundaries, `\r\n` and `\n`, and `event:` + `data:` frames.
 */

export interface SseFrame {
  event?: string;
  data: string;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SseFrame, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;

      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          if (dataLines.length > 0) {
            yield {
              event: currentEvent,
              data: dataLines.join("\n"),
            };
            dataLines = [];
          }
          currentEvent = undefined;
          continue;
        }

        if (line.startsWith(":")) {
          continue; // SSE comment / keep-alive
        }

        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) {
          currentEvent = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          const val = rawLine.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}
