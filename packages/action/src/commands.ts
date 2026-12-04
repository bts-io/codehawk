export function commandSlug(botLogin: unknown) {
  const slug = String(botLogin ?? "").replace(/\[bot\]$/i, "").toLowerCase();
  // The hosted App uses codehawk-app. The unrelated codehawk login cannot receive commands.
  return slug === "codehawk" ? "" : slug;
}
