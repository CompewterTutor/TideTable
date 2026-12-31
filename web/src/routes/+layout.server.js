export function load({ locals }) {
  return { issueLinks: Boolean(locals.issueLinks), viewer: locals.viewer ?? null };
}
