export type ServerSentEvent = { event: string; data: string };

/** Splits a server-sent event stream into events; comments and keep-alives are dropped. */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ServerSentEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];

  const pushLine = (line: string): ServerSentEvent | undefined => {
    if (line === "") {
      if (!data.length) {
        event = "message";
        return undefined;
      }
      const next = { event, data: data.join("\n") };
      event = "message";
      data = [];
      return next;
    }
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    else if (line.startsWith("event:")) event = line.slice(6).trim();
    return undefined;
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      const ready = pushLine(line);
      if (ready) yield ready;
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const ready = pushLine(buffer.replace(/\r$/, ""));
    if (ready) yield ready;
  }
  if (data.length) yield { event, data: data.join("\n") };
}
