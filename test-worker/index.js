export default {
  async fetch(_request, env) {
    const { results } = await env.DB.prepare("SELECT 1 AS alive").all();
    return Response.json({ alive: results[0].alive === 1, secretKept: env.TEST_SECRET === "kept" });
  },
};
