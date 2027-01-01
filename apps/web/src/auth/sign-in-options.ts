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
    // An API from before these fields existed, during a rolling deploy, offers passwords,
    // joins nobody, and leaves organization creation open.
    const body: unknown = await response.json();
    const options = signInOptionsSchema.safeParse(
      typeof body === "object" && body !== null ? { password: true, automaticJoin: false, organizationCreation: true, ...body } : body,
    );
    return options.success ? options.data : null;
  } catch {
    return null;
  }
}

// Whether to offer a new account to anyone who asks. An unknown answer offers it, so the first
// person on a new server is never stranded.
export function offersSignUp(options: SignInOptions | null): boolean {
  return options === null || (options.password && options.organizationCreation);
}
