import { LocalizedError } from "@/i18n";

export async function readApiBody(
  response: Response,
  download: boolean,
): Promise<unknown> {
  if (download) return response.blob();
  if (
    /^application\/(?:[a-z0-9.-]+\+)?json(?:;|$)/i.test(
      (response.headers.get("content-type") ?? "").trim(),
    )
  ) {
    try {
      return await response.json();
    } catch {
      /* A proxy can also return a malformed JSON body. */
    }
  }
  throw new LocalizedError(
    "Unexpected server response. Check the API and proxy configuration.",
  );
}
