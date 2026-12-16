/**
 * Parameter schemas shared by the mobile-automation operations.
 */
import { SWIPE_DIRECTIONS } from "../lib/session-actions.mjs";

export const SESSION_PROPERTY = {
  type: "string",
  description: "Session id from `open` (use `{{#<open step>.data.session#}}` in a workflow)",
};

export const TARGET_PROPERTY = {
  type: "object",
  description:
    "The element, with exactly one of: {id} (Android resource id, e.g. \"add_to_cart\" or \"com.shop:id/add_to_cart\"; iOS accessibility identifier), {text} (visible text; add \"match\": \"contains\" for part of it), {accessibility_id} (Android content-description, iOS accessibility label). Elements are found as they appear: the action waits up to timeout_seconds.",
};

export const TIMEOUT_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: 60,
  default: 15,
  description: "Longest wait for the element to appear, in seconds",
};

export const DIRECTION_PROPERTY = {
  type: "string",
  enum: [...SWIPE_DIRECTIONS],
  description: "Where the finger moves: `up` pulls the content up (a list scrolls down), `down` the reverse",
};
