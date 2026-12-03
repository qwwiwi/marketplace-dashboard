// Runs once when the server starts, before the first request: a broken MPDASH_MARKETPLACES must
// stop the web app as it stops the other services, not every page of it.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  try {
    await import('@mpdash/queries/marketplaces');
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
