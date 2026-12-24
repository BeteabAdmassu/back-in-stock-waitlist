// Local stand-in for a real scheduler: runs the sweep now and then every minute.
const url = `${process.env.APP_URL}/api/cron/sweep`;

async function sweep() {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    console.log(new Date().toISOString(), response.status, await response.text());
  } catch (error) {
    console.error(new Date().toISOString(), `could not reach ${url}:`, error.message);
  }
}

await sweep();
setInterval(sweep, 60_000);
