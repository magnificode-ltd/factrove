import { signInOptionsSchema, type SignInOptions } from "@factrove/contracts";

// The API is the only place sign-in is configured, so the web app asks it.
// Null means there was no usable answer.
export async function fetchSignInOptions(baseUrl: string, signal?: AbortSignal): Promise<SignInOptions | null> {
  try {
    const response = await fetch(`${baseUrl}/api/v1/sign-in-options`, {
      credentials: "omit",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      return null;
    }
    // An API from before these fields existed, during a rolling deploy, offers passwords
    // and joins nobody.
    const body: unknown = await response.json();
    const options = signInOptionsSchema.safeParse(
      typeof body === "object" && body !== null ? { password: true, automaticJoin: false, ...body } : body,
    );
    return options.success ? options.data : null;
  } catch {
    return null;
  }
}
