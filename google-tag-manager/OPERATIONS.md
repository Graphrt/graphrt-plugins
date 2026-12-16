# google-tag-manager operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `google-tag-manager.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `list_accounts` | Tag Manager accounts the credential can see | cursor |
| `get_account` | One Tag Manager account | **account_id** |
| `list_containers` | Containers of an account (web, Android, iOS, server), with their GTM-XXXX public id in publicId | **account_id**, cursor |
| `get_container` | One container: public id, usage context (web, android, ios, server), domain names, tag manager URL | **account_id**, **gtm_container_id** |
| `list_workspaces` | Workspaces of a container (drafts: unpublished work in progress) | **account_id**, **gtm_container_id**, cursor |
| `get_workspace` | One workspace | **account_id**, **gtm_container_id**, **workspace_id** |
| `list_tags` | Tags of a workspace (the draft, not necessarily what is published; use get_live_version for the published tags), with type, parameters, firing and blocking trigger ids and paused flag | **account_id**, **gtm_container_id**, **workspace_id**, cursor |
| `get_tag` | One tag of a workspace | **account_id**, **gtm_container_id**, **workspace_id**, **tag_id** |
| `list_triggers` | Triggers of a workspace, with type and filter conditions | **account_id**, **gtm_container_id**, **workspace_id**, cursor |
| `get_trigger` | One trigger of a workspace | **account_id**, **gtm_container_id**, **workspace_id**, **trigger_id** |
| `list_version_headers` | Published and saved versions of a container as light headers (id, name, counts of tags/triggers/variables), newest first is not guaranteed | **account_id**, **gtm_container_id**, include_deleted, cursor |
| `get_version` | One container version with all its tags, triggers and variables. Version id 0 is the container's default (empty) version | **account_id**, **gtm_container_id**, **version_id** |
| `get_live_version` | The container version that is published right now, with all its tags, triggers and variables: the tags that are active on the site or app | **account_id**, **gtm_container_id** |
