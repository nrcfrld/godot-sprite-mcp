import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

/** Minimal cookie jar: itch.io ties the CSRF token to its session cookie. */
class Cookies {
  private jar = new Map<string, string>();
  absorb(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) this.jar.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  }
  header() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

/**
 * Downloads a free ("name your own price", no login) itch.io upload: load the game page for
 * its CSRF token, ask itch for a signed URL for `uploadId`, then fetch the file to `dest`.
 */
export async function downloadItch(page: string, uploadId: string, dest: string): Promise<string> {
  const cookies = new Cookies();
  const get = async (url: string, init: RequestInit = {}) => {
    const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), cookie: cookies.header() }, redirect: "follow" });
    cookies.absorb(res);
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${url} -> ${res.status}`);
    return res;
  };
  const html = await (await get(page)).text();
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1];
  if (!csrf) throw new Error(`No csrf_token on ${page}`);
  const form = { method: "POST", body: new URLSearchParams({ csrf_token: csrf }), headers: { "content-type": "application/x-www-form-urlencoded" } };
  const signed = (await (await get(`${page}/file/${uploadId}?source=view_game&as_props=1&after_download_lightbox=true`, form)).json()) as { url?: string };
  if (!signed.url) throw new Error(`itch.io gave no download URL for upload ${uploadId} of ${page}`);
  mkdirSync(dirname(dest), { recursive: true });
  await Bun.write(`${dest}.part`, await get(signed.url));
  renameSync(`${dest}.part`, dest);
  return dest;
}
