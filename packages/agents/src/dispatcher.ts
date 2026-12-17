/** Push notice over ntfy. A failed notification must never stop the night. */
export async function notify(message: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) return false;
  try {
    const response = await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: { Title: "Moonlighter" },
      body: message,
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
