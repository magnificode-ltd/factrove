import { signInOptionsSchema } from "@factrove/contracts";
import { browserApiUrl } from "@/public-config";

// The API is the only place Google sign-in is configured, so the web app asks it.
// A failed or unexpected answer keeps the button hidden.
export async function googleSignInEnabled(): Promise<boolean> {
  try {
    const response = await fetch(`${browserApiUrl()}/api/v1/sign-in-options`, {
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) {
      return false;
    }
    const options = signInOptionsSchema.safeParse(await response.json());
    return options.success && options.data.google;
  } catch {
    return false;
  }
}
