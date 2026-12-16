/**
 * google-tag-manager plugin definition: Google Tag Manager API v2, read only
 * (https://developers.google.com/tag-platform/tag-manager/api/v2). Accounts, containers, workspaces, tags, triggers and
 * container versions, including the live version, which is the set of tags that is published on the site right now.
 * Built with the declarative REST layer (docs/declarative-plugins.md); Google credentials come from the shared Google
 * auth files (lib/google-rest-auth.mjs and friends, copied byte for byte from google-analytics).
 *
 * Agent policy: every operation is a GET and a tool. The scope is `tagmanager.readonly` for every request, so no token
 * of this plugin can change a container. There is no `api_request`: the API's other read endpoints (user permissions)
 * list people's e-mail addresses and are outside this plugin's job.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createGoogleAuth, createGoogleErrors, GOOGLE_AUTH_ENV, withGoogleCredentials } from "./lib/google-rest-auth.mjs";

export const READONLY_SCOPE = "https://www.googleapis.com/auth/tagmanager.readonly";
const ACCOUNT = "/tagmanager/v2/accounts/{account_id}";
const CONTAINER = `${ACCOUNT}/containers/{gtm_container_id}`;
const WORKSPACE = `${CONTAINER}/workspaces/{workspace_id}`;

const idParam = (description) => ({ in: "path", type: "string", required: true, minLength: 1, description });
const ACCOUNT_ID = idParam("Numeric account id (from list_accounts: accountId)");
const GTM_CONTAINER_ID = idParam("Numeric container id (from list_containers: containerId, not the GTM-XXXX public id)");
const WORKSPACE_ID = idParam("Workspace id (from list_workspaces: workspaceId; the first workspace is usually 1 or 2)");
const TAG_ID = idParam("Tag id (from list_tags: tagId)");
const TRIGGER_ID = idParam("Trigger id (from list_triggers: triggerId)");
const containerParams = { account_id: ACCOUNT_ID, gtm_container_id: GTM_CONTAINER_ID };
const workspaceParams = { ...containerParams, workspace_id: WORKSPACE_ID };
// GTM v2 lists have no page size parameter: a page comes with `nextPageToken` while there is more.
const listPage = (dataPath) => ({ dataPath, cursorPath: "nextPageToken", cursorParam: "pageToken" });

const operations = [
  { name: "list_accounts", title: "List accounts", description: "Tag Manager accounts the credential can see", path: "/tagmanager/v2/accounts", params: {}, response: listPage("account") },
  { name: "get_account", title: "Get account", description: "One Tag Manager account", path: ACCOUNT, params: { account_id: ACCOUNT_ID } },
  { name: "list_containers", title: "List containers", description: "Containers of an account (web, Android, iOS, server), with their GTM-XXXX public id in publicId", path: `${ACCOUNT}/containers`, params: { account_id: ACCOUNT_ID }, response: listPage("container") },
  { name: "get_container", title: "Get container", description: "One container: public id, usage context (web, android, ios, server), domain names, tag manager URL", path: CONTAINER, params: containerParams },
  { name: "list_workspaces", title: "List workspaces", description: "Workspaces of a container (drafts: unpublished work in progress)", path: `${CONTAINER}/workspaces`, params: containerParams, response: listPage("workspace") },
  { name: "get_workspace", title: "Get workspace", description: "One workspace", path: WORKSPACE, params: workspaceParams },
  { name: "list_tags", title: "List workspace tags", description: "Tags of a workspace (the draft, not necessarily what is published; use get_live_version for the published tags), with type, parameters, firing and blocking trigger ids and paused flag", path: `${WORKSPACE}/tags`, params: workspaceParams, response: listPage("tag") },
  { name: "get_tag", title: "Get tag", description: "One tag of a workspace", path: `${WORKSPACE}/tags/{tag_id}`, params: { ...workspaceParams, tag_id: TAG_ID } },
  { name: "list_triggers", title: "List workspace triggers", description: "Triggers of a workspace, with type and filter conditions", path: `${WORKSPACE}/triggers`, params: workspaceParams, response: listPage("trigger") },
  { name: "get_trigger", title: "Get trigger", description: "One trigger of a workspace", path: `${WORKSPACE}/triggers/{trigger_id}`, params: { ...workspaceParams, trigger_id: TRIGGER_ID } },
  {
    name: "list_version_headers",
    title: "List version headers",
    description: "Published and saved versions of a container as light headers (id, name, counts of tags/triggers/variables), newest first is not guaranteed",
    path: `${CONTAINER}/version_headers`,
    params: { ...containerParams, include_deleted: { in: "query", type: "boolean", wireName: "includeDeleted", description: "Also list deleted versions" } },
    response: listPage("containerVersionHeader"),
  },
  {
    name: "get_version",
    title: "Get version",
    description: "One container version with all its tags, triggers and variables. Version id 0 is the container's default (empty) version",
    path: `${CONTAINER}/versions/{version_id}`,
    params: { ...containerParams, version_id: idParam("Version id (from list_version_headers: containerVersionId)") },
  },
  {
    name: "get_live_version",
    title: "Get live version",
    description: "The container version that is published right now, with all its tags, triggers and variables: the tags that are active on the site or app",
    path: `${CONTAINER}/versions:live`,
    params: containerParams,
  },
];

const basePluginDefinition = withGoogleCredentials(
  defineRestPlugin({
    name: "google-tag-manager",
    version: "0.1.0-beta.1",
    description: "Google Tag Manager API v2, read only: accounts, containers, workspaces, tags, triggers and versions, including the live (published) version (OAuth or service account)",
    apiName: "Google Tag Manager API",
    baseUrl: "https://tagmanager.googleapis.com",
    toolUserToken: { credentialEnv: GOOGLE_AUTH_ENV },
    auth: createGoogleAuth(READONLY_SCOPE),
    extraEnv: [],
    errors: createGoogleErrors("error.status"),
    apiRequest: false,
    operations,
  }),
);

// Every tool only reads.
// Declared for the plugin sandbox besides the API host: oauth2.googleapis.com (the token endpoint of the OAuth and service account grants).
export const pluginDefinition = withToolEffects({ ...basePluginDefinition, sandboxDomains: ["oauth2.googleapis.com"] }, {
  read: operations.map((operation) => operation.name),
});
