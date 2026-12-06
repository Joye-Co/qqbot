/**
 * Pseudonymous group label (`g-<12hex>`) for turn logs, usage, feedback, and knowledge-gap joins.
 * The raw QQ group number never leaves the process.
 */
export async function groupLabel(groupId: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${groupId}`));
  const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `g-${hex.slice(0, 12)}`;
}
