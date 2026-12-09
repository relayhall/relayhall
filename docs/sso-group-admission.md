# Group-Only OIDC Login Admission

This guide explains how operators configure federated OpenID Connect (OIDC) sign-in around directory Group membership rather than per-user claim pins, how new members onboard with zero unshared Project exposure, and how offboarding and login-session revocation work.

Related references: [OIDC Provider Recipes (Entra ID & Google)](sso-provider-recipes.md), [Principals](principals.md), [authorization.md](authorization.md), [grants.md](grants.md), and [roles.md](roles.md).

---

## 1. Authentication Door vs. Authorization Room

RelayHall separates **who may sign in** from **which objects an Account may read or change**:

1. **The authentication door (`SsoAuthenticationService` + `evaluateLoginWhitelist`):**
   - Validates the Identity provider's signed ID token (`iss`, `aud`, `exp`, `nonce`, PKCE `S256`, and optional `requiredClaims`).
   - Resolves or creates the human Account through a proven Identity link keyed by `(identity_provider_id, sub)` — never by mutable display strings or email addresses unless conditioned claim matching is explicitly enabled.
   - Reads the configured OIDC groups claim (`groupsClaim`), records observed opaque group values in directory carriage, and updates `source = 'directory'` rows on bound RelayHall Groups.
   - Evaluates the Identity provider's login group whitelist (`identity_provider_login_groups`) against stored Group membership **before** minting a `relayhall_session` cookie.
2. **The authorization room (`AuthorizationService` + `grants`):**
   - Just-in-time (`jit`) provisioning assigns the minimal Account role (`user`).
   - A `user` Account signing in through an allowed login Group sees **zero** private Projects, **zero** Project-scoped Reports, and **zero** Project Knowledge compartments until an administrator or Project owner explicitly grants access (typically to the Group via `granteeType: "group"`).
   - Unshared point routes (`GET /projects/:id`, `PATCH /projects/:id`, `GET /reports/:id`) answer `404` so object identifiers cannot be probed across Group boundaries.

Avoid pinning individual usernames in `requiredClaims` (such as `{"preferred_username": ["alice", "bob"]}`). `requiredClaims` checks that each configured claim is a string on the ID token matching one of the permitted strings byte-for-byte (`idTokenValidation.ts`): renaming a handle or changing letter case at the Identity provider immediately locks that person out with `SSO_ID_TOKEN_REFUSED`, and onboarding every person requires mutating Identity provider configuration. Keep `requiredClaims` set to `{}` (or limited to deployment-wide tenant string invariants) and gate sign-in through `loginGroupWhitelistEnabled: true`.

---

## 2. Configuring Group-Only OIDC Admission

### Recommended Identity Provider Settings

Configure the enabled Identity provider (`/admin/directory` (*Administration -> Directory*, the Identity providers editor) or `POST /identity-providers` / `PATCH /identity-providers/:id`) with:

| Field | Recommended Value | Purpose |
|---|---|---|
| `status` | `"active"` | Enables the Identity provider (at most one active provider per deployment). |
| `subjectImmutable` | `true` | Declares that `sub` is a stable, non-reassigned identifier at this issuer. |
| `provisioningMode` | `"jit"` | Creates a minimal `user` Account and proven Identity link on first valid login. |
| `groupBindingMode` | `"claim"` | Reads group values from the ID token and syncs bound Group memberships on login. |
| `groupsClaim` | `"groups"` | Claim name or dotted path carrying a string or array of opaque group strings (each `1..1024` UTF-8 bytes). |
| `requiredClaims` | `{}` | No per-user `preferred_username` allowlist; group membership governs admission. |
| `loginGroupWhitelistEnabled` | `true` | Refuses login unless the Account belongs to at least one listed RelayHall Group. |
| `backchannelLogoutEnabled` | `true` | Accepts signed OIDC Back-Channel Logout tokens at `POST /auth/sso/backchannel-logout`. |

Set `scopesRequested` according to your provider: use `openid profile email groups` for providers that gate group claims on a `groups` scope (such as authentik), or `openid profile email` for **Microsoft Entra ID** (where requesting `groups` fails authorization and group claims come from App Registration Token configuration). See [sso-provider-recipes.md](sso-provider-recipes.md).

### Order of Operations (Zero-Lockout Cutover)

An enabled login group whitelist with **zero** listed Groups fails closed (`SSO_LOGIN_GROUP_REFUSED` with audit reason `no_allowed_groups`) so an unfinished configuration never admits everyone. Always configure in this order:

1. **Observe and bind each directory Group** (`/directory` -> *Use this group*, or `POST /directory-group-references/{referenceId}/use`):
   - With `groupBindingMode: "claim"` and `groupsClaim: "groups"` configured (while `loginGroupWhitelistEnabled` is still `false`), sign in once via OIDC with an Account carrying the target group claim (or push the group via SCIM `/scim/v2/Groups`) so RelayHall records the exact opaque group string in `directory_group_references` (`GET /directory-group-references`).
   - Bind the observed reference into a RelayHall Group on `/directory` (*Use this group*), or call:
     ```http
     POST /directory-group-references/{referenceId}/use
     Content-Type: application/json

     { "name": "team-operators", "description": "Operators group" }
     ```
     RelayHall binds `externalGroupRef` byte-for-byte without case-folding or splitting (`POST /groups` creates local-only Groups and does not accept `identityProviderId` or `externalGroupRef`).
2. **Add the bound Groups to the Identity provider's login whitelist:**
   ```http
   POST /identity-providers/{providerId}/login-groups
   Content-Type: application/json

   { "groupId": "<group-uuid>" }
   ```
   Ensure the Group containing deployment administrators (`alice` in `team-operators`) is listed before enabling enforcement.
3. **Enable `loginGroupWhitelistEnabled` and clear any legacy `requiredClaims` username list:**
   ```http
   PATCH /identity-providers/{providerId}
   Content-Type: application/json

   {
     "groupBindingMode": "claim",
     "groupsClaim": "groups",
     "loginGroupWhitelistEnabled": true,
     "requiredClaims": {}
   }
   ```
   `identity_provider.update` records `login_group_whitelist_enabled_before`/`_after`, `group_binding_mode_before`/`_after`, `groups_claim_before`/`_after`, and `required_claims_keys_before`/`_after` (claim keys only, never sensitive claim values) in `audit_events`.

---

## 3. Onboarding a New Group Member

Once a RelayHall Group (such as `team-alpha`) is bound to an `externalGroupRef` and listed in `identity_provider_login_groups`:

1. **Add the person at the Identity provider:** Add `bob` to the upstream directory group (`team-alpha`). No per-user configuration change is needed in RelayHall.
2. **First OIDC sign-in:** When `bob` signs in via OIDC:
   - RelayHall creates human Account `bob` with `role = 'user'` and establishes a proven Identity link for `(providerId, sub)`.
   - Directory carriage records `bob`'s observed group references and adds `(team-alpha, bob, source = 'directory')` to `group_members`.
   - `evaluateLoginWhitelist` matches `team-alpha`, mints a `relayhall_session` cookie, and writes an `sso.login` audit event (`login_group_whitelist: "member"`).
   - If `bob` is later renamed at the Identity provider (`preferred_username` changed), subsequent logins continue to resolve the existing Account through `(providerId, sub)` without error.
3. **Share specific Projects explicitly:** By default, `bob` sees an empty Project list and empty Report list. Grant `team-alpha` access only to the Projects that group should collaborate on:
   ```http
   POST /grants
   Content-Type: application/json

   {
     "granteeType": "group",
     "granteeId": "<team-alpha-group-uuid>",
     "resourceType": "project",
     "resourceId": "<shared-project-uuid>",
     "verb": "read"
   }
   ```
   Issue a second grant with `"verb": "write"` when members should also create or update Tasks and Reports inside that Project, and issue a Knowledge compartment grant when a registered Knowledge source serves that Project's compartment.

### Non-Member Refusal Behaviour

If a person outside all login-allowed Groups (`mallory`) authenticates at the Identity provider:

- In `jit` mode, the Account and Identity link may be recorded with `0` login-allowed Group memberships, **before** the refusal gate runs.
- `evaluateLoginWhitelist` denies admission (`reason: "not_a_member"`), writes an `sso.login_refused` (`outcome: "denied"`) audit event, and **mints zero `auth_sessions` rows**.
- API callers receive HTTP `400` (`{ "error": "SSO refused", "code": "SSO_LOGIN_GROUP_REFUSED", ... }`); browser callbacks (`Accept: text/html`) redirect to `/dashboard/?sso_refused=SSO_LOGIN_GROUP_REFUSED` with no `relayhall_session` cookie set.

---

## 4. Offboarding, Group Revocation, and Login Sessions

### Removing Directory Group Membership

When `bob` is removed from `team-alpha` at the Identity provider:

1. **Re-login is refused:** On the next OIDC callback where the Identity provider emits `bob`'s updated `groups` array (without `team-alpha`), RelayHall removes the `source = 'directory'` row from `group_members` (`group.member_remove`), audits `sso.login_refused` (`reason: "not_a_member"`), and refuses sign-in with `SSO_LOGIN_GROUP_REFUSED`.
2. **Local membership overrides (`source = 'local'`):** Directory sync manages `source = 'directory'` memberships only. If an operator previously added `bob` to `team-alpha` locally on the board (`source = 'local'`), that local row survives directory sync by design and continues to admit `bob` until an operator removes the local Group membership on `/groups` (`DELETE /groups/{groupId}/members/{principalId}`).
3. **Immediate loss of Group-granted object access:** RelayHall evaluates Project and Report authorization against live `group_members` rows on every request. As soon as `bob`'s membership row in `team-alpha` is removed (whether by directory sync, SCIM push, or manual removal on `/groups`), any still-unexpired `relayhall_session` cookie immediately loses read and write access to `team-alpha`'s shared Projects (`GET /projects` omits them; `GET /projects/:id` returns `404`).

### Terminating Live Login Sessions Immediately

Removing an Account from an upstream directory group does not by itself delete an already-issued `relayhall_session` cookie before its idle or absolute TTL expires unless a revocation signal reaches RelayHall. For immediate `401` termination of all live login sessions during offboarding, use one or more of:

1. **OIDC Back-Channel Logout:** Configure the Identity provider to POST a signed logout token (`sid` or `sub`) to `POST /auth/sso/backchannel-logout` when a user signs out or is deactivated upstream. RelayHall revokes matching federated `auth_sessions` rows (`revoke_reason = 'idp_backchannel'`) and disposes any retained encrypted ID tokens in the same statement.
2. **Remove Group membership on RelayHall + disable, terminate, or unlink the Account:**
   - **Unlink Identity link** (`DELETE /identity-providers/links/{linkId}`): revokes the link and every live federated login session bound to it (`revoke_reason = 'link_unlinked'`) in a single transaction (`GET /identity-providers/{providerId}/links` lists links for a provider).
   - **Disable or terminate Account** (`PATCH /principals/{accountId}` with `{ "status": "disabled" }`, or `POST /principals/{accountId}/terminate`): disables or terminates the Account and revokes its active credentials and warrants immediately; `resolveActiveLoginSession` refuses any non-active Account.

### Fail-Closed Claim and Group Deletion Guards

- **Unavailable or malformed group claims:** If an ID token omits the configured `groupsClaim`, carries an OIDC `_claim_names` overage marker, exceeds the per-token group count bound, or contains a non-string, empty, or oversized (`> 1024` UTF-8 bytes) entry, `readGroupClaim` marks the claim unavailable (`absent`, `overage`, or `unparseable`). RelayHall writes no carriage changes, preserves existing memberships, leaves the directory sync watermark unadvanced so staleness is visible, and evaluates the whitelist against retained memberships only (never admitting a new Account from an unreadable claim).
- **Protected login Groups:** `identity_provider_login_groups.group_id` carries `ON DELETE RESTRICT`. A RelayHall Group that gates OIDC login cannot be deleted until an operator removes it from the Identity provider's login group list first.

---

## 5. Rollback and Break-Glass Recovery

- **Rotating login-allowed Groups without downtime:** Add the replacement RelayHall Group to `identity_provider_login_groups` first, verify login with a member Account, and only then call `DELETE /identity-providers/{providerId}/login-groups/{oldGroupId}`. Never remove the last Group while `loginGroupWhitelistEnabled` is `true` unless you intend to refuse all federated logins.
- **Break-glass administrator sign-in:** Local password sessions for administrator Accounts remain independent of OIDC discovery and login group whitelists. If an upstream Identity provider outage or claim misconfiguration blocks OIDC callbacks, sign in with the break-glass local administrator Account to inspect `/audit` (`GET /audit`, filtering `action = 'sso.login_refused'` or `'identity_provider.update'`) and repair the Identity provider or Group binding.
- **Disabling open JIT creation:** If you want to stop creating new Accounts while keeping existing proven Identity links active for members of allowed Groups, switch `provisioningMode` from `"jit"` to `"invited"` while leaving `loginGroupWhitelistEnabled: true` and `requiredClaims: {}` intact.
