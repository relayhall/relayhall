# OIDC Identity Provider Recipes (Microsoft Entra ID & Google OIDC)

This guide covers provider-specific settings for connecting RelayHall to **Microsoft Entra ID** and **Google OpenID Connect (OIDC)** using RelayHall's generic OIDC relying party (`SsoAuthenticationService`, `SsoDiscoveryService`, `SsoLogoutService`).

Related references: [Group-Only OIDC Login Admission](sso-group-admission.md), [Principals](principals.md), and [Deployment Seams](seams.md).

---

## 1. Secret Management & Redirect URIs (All Providers)

1. **Public redirect URIs:**
   - RelayHall constructs the login callback URI strictly from `RELAYHALL_PUBLIC_API_URL` (`<RELAYHALL_PUBLIC_API_URL>/auth/sso/callback`, e.g. `https://board.example.com/api/auth/sso/callback`).
   - Register `<RELAYHALL_PUBLIC_APP_URL>/` (e.g. `https://board.example.com/`) as an allowed redirect URI at providers that support RP-initiated logout via `end_session_endpoint`.
2. **Client secret (`clientSecret` vs `clientSecretEnv`):**
   - When creating or updating a provider directly with `POST /identity-providers` (or `relayhall identity-provider create --client-secret-file <path>` / `--client-secret-prompt`), pass `clientSecret` directly — RelayHall encrypts and stores it without returning it on reads.
   - When filing a root `identity_provider.policy` change request that references a backend environment variable via `clientSecretEnv`, the variable name **must** match `^RELAYHALL_IDP_SECRET_[A-Z0-9][A-Z0-9_]{0,99}$` (e.g. `RELAYHALL_IDP_SECRET_ENTRA`, `RELAYHALL_IDP_SECRET_GOOGLE`). Any other name (such as `ENTRA_OIDC_CLIENT_SECRET`) is refused with `422 INVALID_SECRET_ENV_REF` (`E716ChangeTargets.ts`).
3. **Outbound endpoint origin allowlist (`additionalEndpointOrigins`):**
   - `SsoDiscoveryService` / `assertEndpointOrigin` requires every URL in the provider's OIDC discovery document (`authorization_endpoint`, `token_endpoint`, `userinfo_endpoint`, `jwks_uri`, `end_session_endpoint`) to share the exact origin of `issuer` **or** appear in `additionalEndpointOrigins`. Any unlisted secondary origin fails discovery/login with `ENDPOINT_ORIGIN_NOT_ALLOWED`.

---

## 2. Microsoft Entra ID (v2.0)

### Azure Portal App Registration
1. **Supported account types:** *Accounts in this organizational directory only (Single tenant)*.
2. **Authentication -> Redirect URIs (Web):**
   - `https://<board-host>/api/auth/sso/callback`
   - `https://<board-host>/` *(for RP-initiated logout via `end_session_endpoint`)*
   - Do **not** configure Entra's Front-channel Logout URL to `/api/auth/sso/backchannel-logout`: `routes/sso.ts` implements `POST /api/auth/sso/backchannel-logout` for OIDC Back-Channel Logout JSON `{ logout_token }` only and has no front-channel `GET` route.
3. **Token configuration -> Add groups claim:**
   - Choose **Security groups** or **Groups assigned to the application** (recommended for large tenants to avoid `_claim_names` overage when a user has >200 groups) and emit **Group ID** in the **ID** token.

### RelayHall Provider Fields
| Field | Value | Notes |
|---|---|---|
| `issuer` | `"https://login.microsoftonline.com/<TENANT_ID>/v2.0"` | Exact v2.0 `iss` claim |
| `discoveryUrl` | `"https://login.microsoftonline.com/<TENANT_ID>/v2.0/.well-known/openid-configuration"` | OIDC metadata & JWKS |
| `clientAuthMethod` | `"client_secret_post"` | Pass `clientSecret` on create, or `clientSecretEnv: "RELAYHALL_IDP_SECRET_ENTRA"` in a policy change request |
| `additionalEndpointOrigins` | `["https://graph.microsoft.com"]` | Required for Entra's `userinfo_endpoint` (`https://graph.microsoft.com/oidc/userinfo`) |
| `scopesRequested` | `"openid profile email"` | Do **not** add `groups` here; Entra rejects unknown `groups` scope and emits the `groups` claim from App Registration token config |
| `handleClaim` | `"preferred_username"` | Account handle on JIT creation |
| `groupsClaim` | `"groups"` | Emitted directory group UUIDs (`groupBindingMode: "claim"`) |
| `requiredClaims` | `{}` | Govern access with `loginGroupWhitelistEnabled: true` |
| `subjectImmutable` | `true` | Entra v2 `sub` is pairwise immutable per app |
| `provisioningMode` | `"jit"` | Or `"directory"` when pairing with SCIM |
| `backchannelLogoutEnabled` | `false` | Entra v2 uses front-channel logout, not back-channel `POST { logout_token }` |
| `stepUpPolicy` | `{"prompt_login": true, "max_age": 0}` | Default fresh re-authentication (`auth_time >= requested_at`); set `max_age` only if provider testing requires a positive ceiling, while `max_age_requested` stays `0` internally |

---

## 3. Google OpenID Connect (OIDC)

Google's OIDC discovery document (`https://accounts.google.com/.well-known/openid-configuration`) splits endpoints across four distinct `https://` origins.

### Google Cloud Console OAuth Client
1. **Application type:** *Web application*.
2. **Authorized redirect URIs:** `https://<board-host>/api/auth/sso/callback`.

### RelayHall Provider Fields
| Field | Value | Notes |
|---|---|---|
| `issuer` | `"https://accounts.google.com"` | Exact ID token `iss` |
| `discoveryUrl` | `"https://accounts.google.com/.well-known/openid-configuration"` | Standard Google discovery URL |
| `clientAuthMethod` | `"client_secret_post"` | Or `"client_secret_basic"` (`clientSecret` or `RELAYHALL_IDP_SECRET_GOOGLE`) |
| `additionalEndpointOrigins` | `["https://oauth2.googleapis.com", "https://openidconnect.googleapis.com", "https://www.googleapis.com"]` | Covers Google's `token_endpoint`, `userinfo_endpoint`, and `jwks_uri` |
| `scopesRequested` | `"openid profile email"` | Standard Google scopes (Google OIDC ID tokens do not carry directory `groups` claims) |
| `handleClaim` | `"email"` | Or `"preferred_username"` / Google Workspace claim; Google OIDC omits `preferred_username` by default |
| `requiredClaims` | `{"hd": "example.com"}` *(optional)* | Restrict Workspace hosted domain (`hd`); leave `{}` or use invited/directory provisioning when restricting individual users |
| `subjectImmutable` | `true` | Google OIDC `sub` is immutable per account |
| `allowClaimMatching` | `false` | Keep `false` so authentication always binds by `(issuer, sub)` |
| `backchannelLogoutEnabled` | `false` | Google OIDC does not advertise back-channel logout or `end_session_endpoint` |
| `stepUpPolicy` | `{"prompt_login": true, "max_age": 0}` | Forces fresh Google login (`auth_time >= requested_at`) on step-up |

---

## 4. Logout Behavior Across Providers

`SsoLogoutService` exposes three distinct mechanisms:
1. **Local logout (`POST /api/auth/sso/logout`):** Always revokes RelayHall's `auth_sessions` row and clears the session cookie.
2. **RP-initiated logout (`end_session_endpoint`):** Returned only when the provider's validated discovery document advertises `end_session_endpoint` (Entra ID does; Google does not). RelayHall passes `client_id` and `post_logout_redirect_uri=<app>/` (and `id_token_hint` only when `retainIdToken: true` is enabled on the provider).
3. **Back-channel logout (`POST /api/auth/sso/backchannel-logout`):** Accepts `POST` JSON `{ "logout_token": "<jwt>" }` when `backchannelLogoutEnabled: true` and the provider advertises `backchannel_logout_supported: true` (e.g. authentik or Keycloak). Leave `backchannelLogoutEnabled: false` for providers like Entra ID or Google that do not send OIDC Back-Channel Logout tokens.
