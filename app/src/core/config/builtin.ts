/**
 * Build-time defaults for the distributed app (DECISIONS D15).
 *
 * OneDrive OAuth needs an *application* registration, not a per-user one:
 * the developer registers a single multi-tenant + personal-accounts app, and
 * every user authorizes his/her own OneDrive against it. The client id is a
 * public identifier (like Joplin's or rclone's built-in app id), so shipping it
 * inside the app is normal and safe. There is deliberately **no client secret**:
 * Bighub is a public client using authorization-code + PKCE.
 *
 * End users therefore never touch Azure. The value below is the app registration
 * owned by this build's developer; it can be overridden per machine through
 * 设置 → OneDrive (or BIGHUB_OD_CLIENT_ID before the first run) for self-hosting.
 *
 * Changing this value is a product decision: all installs that rely on the
 * default share this registration, its consent screen and its Graph throttling.
 */
export const BUILTIN_OD_CLIENT_ID = '767cf4c1-00b9-4617-867c-0ac1265ffded'
