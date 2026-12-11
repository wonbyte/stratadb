// Waits until a Worker's workers.dev address answers steadily and prints
// that address.
//
//   node scripts/ore/wait-for.mjs <worker> <streak>
//
// Up means <streak> good answers in a row, alternating /health and / (the
// second with GUIDE_API_TOKEN as its bearer token, when set), within five
// minutes. Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.
const [worker, streakArg] = process.argv.slice(2);
const wanted = Number(streakArg ?? "1");
if (!worker || !Number.isInteger(wanted) || wanted < 1) {
  console.error("usage: node scripts/ore/wait-for.mjs <worker> <streak>");
  process.exit(2);
}
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain`,
  { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } },
);
const { result } = await response.json();
const url = `https://${worker}.${result.subdomain}.workers.dev`;
const token = process.env.GUIDE_API_TOKEN;
const headers = token ? { authorization: `Bearer ${token}` } : {};
let streak = 0;
for (let attempt = 0; attempt < 150; attempt++) {
  const path = wanted > 1 && attempt % 2 === 1 ? "/" : "/health";
  const answer = await fetch(`${url}${path}`, { headers }).catch(() => null);
  streak = answer?.ok ? streak + 1 : 0;
  await answer?.body?.cancel();
  if (streak >= wanted) {
    console.error(`${url} is up after ${attempt + 1} requests`);
    console.log(url);
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
console.error(`${url} did not answer steadily within five minutes`);
process.exit(1);
