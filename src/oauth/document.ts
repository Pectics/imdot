// Both the CIMD and the documents returned by the public reverse proxy are
// small. Limit decoded bytes even for chunked and compressed responses.
export async function readDocument(response: Response, expectedStatus = 200): Promise<unknown> {
  if (
    response.status !== expectedStatus ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
