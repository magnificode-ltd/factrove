# Folders

## Purpose

A folder groups artifacts in the library. It is metadata on the artifact row. Filing or moving an artifact changes `artifact.folder_id` only. Object storage, the object key, the content revision, and the public filename stay as they are.

## Current behavior

A caller needs a session or an API key, and a current organization, before these routes run. The same guard as artifacts applies. See [artifacts.md](artifacts.md), [organizations.md](organizations.md), and [auth.md](auth.md).

`folder` stores `id`, `creator_user_id`, `organization_id`, `access_type`, `parent_id`, `name`, `created_at`, and `updated_at`. `parent_id` null is the root of that access scope. `access_type` uses the existing `private` and `org_shared` values. `artifact.folder_id` is nullable and points at `folder`. Existing artifacts stay null. Both foreign keys are `ON DELETE RESTRICT`. Deleting a user, an organization, a parent folder, or a folder that still holds an artifact is refused by the database.

Names are one line of 1 to 120 characters after the same NFC normalization as an artifact name. Sibling names are unique without regard to case. A private folder is unique among the creator's private siblings in that organization. An org-shared folder is unique among org-shared siblings in that organization. A private `Plans` and an org-shared `Plans` can both exist. The same name can exist under a different parent, and two members can each have a private folder of the same name. Root siblings and nested siblings are separate. A duplicate is `409 FOLDER_NAME_TAKEN`.

A folder nests only under a parent in the same organization with the same `access_type`. A different organization or access is `400 INVALID_REQUEST` with message `A folder can only be nested under a folder in the same organization with the same access.` A folder at the root is depth 1. The deepest allowed folder is depth 5. Creating or moving past that is `400 INVALID_REQUEST` with message `A folder can be nested at most 5 levels deep.` Moving a folder into itself, or into one of its descendants, is `400 INVALID_REQUEST` with message `A folder cannot be moved into itself.` An organization holds at most 200 folders. The next create is `400 FOLDER_LIMIT`. Lists are the full set, `created_at` descending, then `id` descending.

Folder writes are creator-only, including rename, move, and delete. Another member, including one who can read an org-shared folder, receives `404 FOLDER_NOT_FOUND`. A session may change a folder that user created in any organization. An API key may change one only when the folder belongs to the key's organization. Create always uses the caller's current organization. The client does not send a creator id or an organization id.

`GET /api/v1/folders?view=mine` lists folders the caller created. For a session that is every organization. For an API key it is the key's organization. Both access types are included. `view=org` lists `org_shared` folders in the current organization. Omitted `view` is `mine`.

`POST /api/v1/folders` with `{ "name": "<folder name>" }` creates a private root folder and returns `201` `{ folder }`. Optional `accessType` is `private` or `org_shared`. Optional `parentId` is a folder id or null. `PATCH /api/v1/folders/{id}/name` with `{ "name": "<folder name>" }` renames it. `PATCH /api/v1/folders/{id}/parent` with `{ "parentId": "<folder id>" }` or `{ "parentId": null }` moves it. Sending the current name or the current parent returns the folder and does not write. `DELETE /api/v1/folders/{id}` returns `204` when the folder has no child folders and no artifacts. Otherwise it is `409 FOLDER_NOT_EMPTY`. Nothing is moved to the root, and nothing else is deleted.

An artifact's folder is chosen by the creator and stays in the artifact's organization.

- A private artifact can sit in a private folder that creator owns, or at the root (`folder_id` null).
- An `org_shared` artifact can sit in an `org_shared` folder in that organization, in a private folder that creator owns, or at the root.
- A folder the caller cannot read, and a missing folder, are `404 FOLDER_NOT_FOUND`.
- A folder the caller can read that breaks those rules is `400 INVALID_REQUEST` with message `That artifact cannot be placed in this folder.`

`POST /api/v1/artifacts` accepts optional multipart `folderId`. Omitting it stores null. `PATCH /api/v1/artifacts/{id}/folder` with `{ "folderId": "<folder id>" }` or `{ "folderId": null }` moves an existing artifact. Only the creator can call it. Another member gets `404 ARTIFACT_NOT_FOUND`. The object key is not read or written.

`GET /api/v1/artifacts` accepts optional `folder`. Omitted, the list is the same flat list as before. `folder=root` keeps artifacts whose visible folder is null. `folder=<id>` keeps artifacts whose visible folder is that id. An unreadable or missing id is `404 FOLDER_NOT_FOUND`. `type` still filters independently.

The creator always receives the stored `folderId`. Another caller who can read the artifact receives null when they cannot read that folder. An `org_shared` artifact left in the creator's private folder stays there when that folder is in the artifact's organization. Other members see it at the organization root. The owner sees it in the folder. `folder=<id>` matches that id as a UUID, so letter case does not matter.

`PATCH` from `private` to `org_shared` keeps `folder_id` when the folder still fits the artifact's organization and the new access. A session share can set `organization_id` to the caller's current organization. When that is a different organization, the old folder no longer fits, and the same transaction sets `folder_id` to null. Claiming seeded artifacts does the same when the destination organization or creator makes the folder unfit. Replace, rename, type change, and public share create or revoke do not change `folderId`. Replace rejects a `folderId` field. Public artifact and share responses have no folder field. See [sharing.md](sharing.md).

Signed-in artifact responses include `folderId`. It is a UUID or null. Older clients can ignore it.

The web library shows the folder tree beside My artifacts and Organization artifacts. My artifacts lists the caller's private folders in the current organization. Organization artifacts lists that organization's `org_shared` folders. All artifacts is the flat list, with no `folder` query, and stays the default. All unfiled is `?folder=root`. A folder is `?folder=<id>`. Those links are the back and forward history. New folder creates a private folder in My artifacts and an `org_shared` folder in Organization artifacts, inside the open folder, or at the top when All artifacts or All unfiled is open. Rename and delete sit on each folder the caller created. Delete asks for confirmation. `409 FOLDER_NOT_EMPTY` is shown as "Move or delete what's inside first". The row menu's Move to folder is creator-only. A private artifact can move to that person's private folders or All unfiled. An `org_shared` artifact can also move to an organization folder. The type, format, and access badges stay on one line.

## Decisions

Folders do not own bytes. There is no folder object key, no copy, and no prefix in the bucket. A move is one column update.

Uniqueness is four partial indexes on `lower(name)`. Root rows (`parent_id` null) and nested rows are indexed separately, because a unique index cannot treat null as one sibling group. Private indexes include `creator_user_id`. Org-shared indexes do not. Those indexes are SQL only. `schema.prisma` cannot express them, and a later schema edit must not drop them.

Folder writes for one organization take a transaction advisory lock on that organization id. They do not lock the organization row, so a public share's foreign-key check can still take its KEY SHARE lock. The advisory lock is acquired before any folder or artifact row lock.

Delete checks for child folders and filed artifacts, then deletes the folder. A concurrent file or nest that lands first hits `ON DELETE RESTRICT` and is returned as `409 FOLDER_NOT_EMPTY`. The cap is counted under the same advisory lock.

The CLI does not grow folder commands in this change. A client that already uploads, lists, renames, replaces, and shares keeps working. `folderId` on the artifact DTO is optional for those clients. The API still sends it.

## Open items

The CLI does not show folders yet. Pagination and search stay out of this feature.
