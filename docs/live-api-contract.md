# Google Drive API v3 Live Contract Verification (`drive.file`)

- **Issue**: [#39](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/39) (parent spec [#34](https://github.com/XiHanShui/Obsidian-Google-Drive/issues/34))
- **Unblocks**: `#41` (server-side `files.copy` conflict copies), `#42` (optimistic `PATCH` + `version`-jump Drive Revisions rescue), `#43` (`drive.file` single-query listing + AIMD + Drive Batch API)
- **Verified**: `2027-01-02T04:18Z–04:20Z` against production `https://www.googleapis.com`
- **Scope**: Confirmed OAuth `grant_type=refresh_token` token exchange (`HTTP 200`) with configured scope `drive.file` and granted scope `https://www.googleapis.com/auth/drive.file`.
- **Isolation & Cleanup**: All requests ran exclusively inside brand-new disposable folders (`_gdrive_sync_contract_smoke_*` and `_gdrive_sync_ver_probe_*`) created in My Drive root. Zero reads or writes touched any personal vault or pre-existing Drive items. Every disposable root folder was trashed via `PATCH /drive/v3/files/{id}?fields=id,trashed` (`{"trashed":true}`) and verified `HTTP 200` + `trashed: true`. All Drive resource IDs below are replaced with synthetic placeholders (`<...>`).

---

## Contract 1: Server-Side `files.copy` under `drive.file` (for `#41`)

### Observed Request & Response

1. Created app-owned file `a.md` (`"hello v1\n"`, 9 bytes, local MD5 `76e28362a05f4ea3a3f158f3c8c4eaa9`) inside `<disposable-root-id>` via `POST /upload/drive/v3/files?uploadType=multipart&fields=id,name,parents,mimeType,md5Checksum,modifiedTime,size,trashed,version` → `HTTP 200`.
2. Copied server-side:
   - **Request**: `POST https://www.googleapis.com/drive/v3/files/<file-a-id>/copy?fields=id,name,parents,mimeType,md5Checksum,modifiedTime,size,trashed,version`
   - **Body**: `{"name":"a (copy).md","parents":["<disposable-root-id>"]}`
   - **HTTP Status**: `200 OK`
   - **Returned JSON**:
     ```json
     {
       "id": "<file-copy-id>",
       "name": "a (copy).md",
       "mimeType": "text/markdown",
       "trashed": false,
       "parents": ["<disposable-root-id>"],
       "version": "1",
       "modifiedTime": "2027-01-02T04:18:52.858Z",
       "md5Checksum": "76e28362a05f4ea3a3f158f3c8c4eaa9",
       "size": "9"
     }
     ```
3. Verification download (`GET /drive/v3/files/<file-copy-id>?alt=media`): `HTTP 200`, exact 9 bytes `"hello v1\n"`, MD5 matches `76e28362a05f4ea3a3f158f3c8c4eaa9`.

### Contract Summary for `#41`

- `files.copy` succeeds under `drive.file` on app-created files in the same parent folder with **0 uploaded bytes**.
- Response returns all `FILE_FIELDS` (`id`, `name`, `parents`, `mimeType`, `md5Checksum`, `modifiedTime`, `size`, `trashed`, `version`).
- `md5Checksum` strictly equals the original remote file's `md5Checksum`; `size` and `version` are JSON strings (`"9"`, `"1"`); `parents` strictly equals `[parentId]`; `modifiedTime` is a fresh server timestamp for the copy.
- Safe abort invariant holds: verify `copy.md5Checksum === expectedRemoteMd5` and `copy.parents?.includes(parentId)` before updating the original remote file.

---

## Contract 2: `POST https://www.googleapis.com/batch/drive/v3` (for `#43`)

### Observed Request Format

- **Endpoint**: `POST https://www.googleapis.com/batch/drive/v3`
- **Outer Headers**:
  - `Authorization: Bearer <access_token>` (inherited by all sub-requests; per-part `Authorization` headers are NOT required)
  - `Content-Type: multipart/mixed; boundary=<reqBoundary>`
- **Part Format** (CRLF `\r\n` delimited):
  ```http
  --<reqBoundary>
  Content-Type: application/http
  Content-ID: <create-folder-1>

  POST /drive/v3/files?fields=id%2Cname%2Cparents%2CmimeType%2Cmd5Checksum%2CmodifiedTime%2Csize%2Ctrashed%2Cversion HTTP/1.1
  Content-Type: application/json; charset=UTF-8

  {"name":"batch-dir-1","mimeType":"application/vnd.google-apps.folder","parents":["<disposable-root-id>"]}
  --<reqBoundary>--
  ```

### Observed Batch 1 (5× Folder Creation)

- **Outer HTTP Status**: `200 OK`
- **Outer `Content-Type`**: `multipart/mixed; boundary=batch_CfwzpxaNCANFOakHPc7ZLrjslf2WKbQe` (unquoted boundary token prefixed with `batch_`)
- **Line Endings**: `CRLF (\r\n)`
- **Parts**: 5 parts returned; each part had:
  - Outer part headers:
    - `Content-Type: application/http`
    - `Content-ID: <response-create-folder-N>` (Google prepends `response-` inside `<...>` to the request's `Content-ID`)
  - Blank line (`\r\n\r\n`)
  - Inner HTTP status line: `HTTP/1.1 200 OK`
  - Inner headers (Title-Case, non-deterministic order across parts): `Cache-Control`, `Expires`, `Date`, `Content-Type: application/json; charset=UTF-8`, `Content-Length`
  - Blank line (`\r\n\r\n`)
  - Inner JSON body:
    ```json
    {
      "id": "<batch-dir-1-id>",
      "name": "batch-dir-1",
      "mimeType": "application/vnd.google-apps.folder",
      "trashed": false,
      "parents": ["<disposable-root-id>"],
      "version": "1",
      "modifiedTime": "2027-01-02T04:18:56.089Z"
    }
    ```
  - Note: Folders omit `md5Checksum` and `size` even when requested in `fields`.

### Observed Batch 2 (5× Trash `PATCH` + 1× Invalid ID `PATCH`)

- **Outer HTTP Status**: **`200 OK`** (even though part 6 failed with `404`!)
- **Outer `Content-Type`**: `multipart/mixed; boundary=batch_51kwXgmlkrXTuRrAyTN99c9_nTx6h_Yq`
- **Parts 1–5**:
  - `Content-ID: <response-trash-folder-1..5>`
  - Status line: `HTTP/1.1 200 OK`
  - Body: `{"id":"<batch-dir-N-id>","trashed":true}`
- **Part 6 (invalid ID `nonexistent_contract_smoke_id_000`)**:
  - `Content-ID: <response-trash-invalid-6>`
  - Status line: `HTTP/1.1 404 Not Found`
  - Body:
    ```json
    {
      "error": {
        "code": 404,
        "message": "File not found: nonexistent_contract_smoke_id_000.",
        "errors": [
          {
            "message": "File not found: nonexistent_contract_smoke_id_000.",
            "domain": "global",
            "reason": "notFound",
            "location": "fileId",
            "locationType": "parameter"
          }
        ]
      }
    }
    ```

### Parser & Retry Contract for `#43`

1. Extract response boundary from outer `Content-Type` header (case-insensitive header lookup, accept both unquoted `boundary=batch_...` and quoted `boundary="..."`).
2. Split body on `--<boundary>` (support both `\r\n` and `\n`; terminate at `--<boundary>--`).
3. Within each part, split outer MIME headers from the embedded HTTP message on the first double newline (`\r\n\r\n` or `\n\n`), then split inner HTTP status line + inner headers from inner body on the next double newline.
4. Correlate responses to requests via `Content-ID` (case-insensitive header lookup, strip optional `<...>` brackets and strip leading `response-` prefix), because batch response order is not guaranteed to match request order.
5. Parse per-part status from `^HTTP\/\d(?:\.\d)?\s+(\d{3})` and never assume outer `HTTP 200` implies all parts succeeded. Classify retryable sub-responses (`429`, `500–504`, or `403` with `rateLimitExceeded`/`userRateLimitExceeded`/`backendError`) independently per part so only failed retryable items are re-sent.
6. Never send media upload/download requests through `/batch/drive/v3`; restrict batching to metadata-only calls (`POST /drive/v3/files` folder creates, `PATCH /drive/v3/files/{id}` moves/renames/trashes).

---

## Contract 3: Optimistic `PATCH` `version` + Drive Revisions (for `#42`)

### Observed Sequence A (`a.md`: Create → `PATCH` v2 → `PATCH` v3 → Revisions)

| Step | Operation | HTTP | `version` | Delta | `md5Checksum` | `size` |
|------|-----------|------|-----------|-------|---------------|--------|
| v1 | `POST /upload/drive/v3/files?uploadType=multipart` (`"hello v1\n"`) | 200 | `"1"` | — | `76e28362a05f4ea3a3f158f3c8c4eaa9` | `"9"` |
| v2 | `PATCH /upload/drive/v3/files/{id}?uploadType=multipart` (`"hello v2\n"`, metadata `{}`) | 200 | **`"3"`** | **`+2`** | `be25610d091ecb2f6f8d9d1cc86bc8af` | `"9"` |
| v3 | `PATCH /upload/drive/v3/files/{id}?uploadType=multipart` (`"hello v3\n"`, metadata `{}`) | 200 | `"4"` | `+1` | `da14b6318f2bbab13ca99de7cabc2668` | `"9"` |

- `GET /drive/v3/files/<file-a-id>/revisions?fields=nextPageToken,revisions(id,modifiedTime,md5Checksum,size,keepForever)` returned `HTTP 200`, `hasNextPageToken: false`, **3 distinct revisions** (`v1`, `v2`, `v3`) with zero coalescing even when v2 and v3 were uploaded 1.7s apart:
  - Index 0: `<rev-1-id>`, `md5Checksum` = v1, `size: "9"`, `keepForever: false`
  - Index 1: `<rev-2-id>`, `md5Checksum` = v2, `size: "9"`, `keepForever: false`
  - Index 2: `<rev-3-id>`, `md5Checksum` = v3, `size: "9"`, `keepForever: false`
- All revision IDs were opaque 51-character `[a-zA-Z0-9_-]+` strings (compatible with `GoogleDriveClient.downloadRevision`'s validation regex).
- `GET /drive/v3/files/<file-a-id>/revisions/<rev-2-id>?alt=media` returned `HTTP 200`, exact 9 bytes `"hello v2\n"`, and MD5 `be25610d091ecb2f6f8d9d1cc86bc8af` matching both the revision metadata and the v2 upload response.

### Critical Production Quirks Discovered (Follow-up Probe on `b1.md`, `b2.md`, `a (copy).md`)

A follow-up probe specifically investigated the `+2` version jump (`"1" → "3"`) and `modifiedTime` ordering, uncovering **two critical Drive v3 behaviors** that directly affect `#42`:

#### Quirk 1: Drive asynchronously increments `version` in the background (with ZERO concurrent writes), while `headRevisionId` stays constant

Observed on `b2.md` with `fields=...,version,headRevisionId`:

| Step | Action | `version` | `headRevisionId` |
|------|--------|-----------|------------------|
| 1 | `POST` create (`"b2 v1\n"`) | `"1"` | `<b2-rev-1>` |
| 2 | `GET` immediately (0s) | `"1"` | `<b2-rev-1>` |
| 3 | `GET` after 4s idle (**0 writes!**) | **`"2"`** (+1 async!) | `<b2-rev-1>` (unchanged) |
| 4 | `PATCH` multipart (`"b2 v2 backdated\n"`) | `"3"` | `<b2-rev-2>` |
| 5 | `PATCH` `uploadType=media` (`"b2 v3 media only\n"`) | `"4"` | `<b2-rev-3>` |
| 6 | `GET` after 4s idle (**0 writes!**) | **`"6"`** (+2 async!) | `<b2-rev-3>` (unchanged) |

Additionally:
- On `b1.md` (immediate back-to-back `PATCH`es with no sleep): `create` (`"1"`) → `patch1` (`"2"`, `+1`) → `patch2` (`"4"`, `+2` because Drive's background processing bumped `version` between requests).
- On `a (copy).md`: a metadata-only rename (`PATCH /drive/v3/files/{id}` with `{"name":"..."}`) also incremented `version` by `+1` (`"3" → "4"`) without creating a new content revision.

**Impact for `#42`**:
- **`Number(after.version) === Number(before.version) + 1`** is a **strictly safe fast path**: since `version` is monotonically increasing on every mutation, `+1` guarantees our `PATCH` was the sole mutation since `before` — zero `revisions.list` call needed.
- **`Number(after.version) > Number(before.version) + 1`** is **NOT** sufficient proof of a concurrent edit! Because Drive routinely increments `version` asynchronously after uploads (`+1` or `+2` within ~1–4 seconds) and on metadata-only mutations, `#42` **MUST treat `delta > 1` as a verification trigger** (calling `GET /revisions`), NOT an unconditional conflict!
  - If `GET /revisions` shows NO unseen content revision between `before` and `after` (i.e., the immediately prior content revision still matches `before.headRevisionId` or `before.md5Checksum` + `before.modifiedTime`), the version jump was benign Drive background indexing or metadata-only change — **do NOT create a false-positive conflict copy**.
  - Only when an unseen revision with a different `id` and content (`md5Checksum`) exists between `before` and `after` is it a true concurrent write requiring rescue via `downloadRevision`.

#### Quirk 2: `revisions.list` is sorted by `modifiedTime` ASCENDING, NOT upload order

Observed on `b2.md` when `patch1` passed a backdated `modifiedTime` (2 minutes earlier than `b2-rev-1`):
- `b2-rev-1` uploaded at `04:19:50.293Z` (`md5: 53ae...`)
- `b2-rev-2` uploaded **after** `b2-rev-1`, with `modifiedTime: 04:17:55.591Z` (`md5: 9986...`)
- `GET /drive/v3/files/<b2-id>/revisions` returned:
  - **Index 0**: `<b2-rev-2>` (`04:17:55.591Z`, newest upload!)
  - **Index 1**: `<b2-rev-1>` (`04:19:50.293Z`, original upload!)
- After uploading `b2-rev-3` (`04:19:59.113Z`), `GET /revisions` returned `[<b2-rev-2>, <b2-rev-1>, <b2-rev-3>]`.
- Meanwhile, `headRevisionId` on the `PATCH` response (`<b2-rev-2>` after `patch1`, `<b2-rev-3>` after `patch2`) **always accurately pointed to the just-uploaded revision**, regardless of `modifiedTime`!

**Impact for `#42`**:
1. Include `headRevisionId` in the `PATCH` response `fields` (and optionally cache `headRevisionId` in memory on `RemoteNode` when fetched from `files`/`changes`) so `#42` always knows which revision ID is its own just-uploaded revision (`after.headRevisionId`), instead of blindly assuming `revisions[revisions.length - 1]` is our upload and `revisions[revisions.length - 2]` is the overwritten revision.
2. When inspecting `revisions.list` on a `version` jump (`delta > 1`), paginate through all pages (`pageSize=1000`, following `nextPageToken`) if needed, exclude `rev.id === after.headRevisionId`, and locate the prior head revision using `before.headRevisionId` (exact) or `(before.md5Checksum, before.modifiedTime)` (fallback) to distinguish genuine concurrent edits from both Drive background version bumps and ancient pre-existing revisions.
3. Also note: passing a client `modifiedTime` that is older than `before.modifiedTime` causes `revisions.list` to sort the new revision earlier than `before`. Excluding `after.headRevisionId` protects against downloading our own revision by mistake.
