/**
 * Official TikTok Login Kit / Display API client.
 * Strictly forbids scraping or credential automation.
 */
export async function fetchTikTokAccountSummary({
  accessToken = process.env.TIKTOK_OAUTH_TOKEN,
  action = "profile",
  egressLogger,
  fetchFn = fetch,
}) {
  if (!["profile", "videos"].includes(action)) {
    return {
      status: "denied",
      reply:
        "A API oficial do TikTok não oferece esse recurso. Por segurança e conformidade, não realizo scraping nem automação de login.",
    };
  }
  if (!accessToken) {
    return {
      status: "error",
      reply: "TikTok não conectado. Faça o login oficial via Login Kit antes.",
    };
  }

  try {
    if (action === "profile") {
      const url = "https://open.tiktokapis.com/v2/user/info/?fields=display_name,follower_count,following_count,likes_count,video_count";
      egressLogger.log({
        destination: url,
        category: "tiktok_display_api",
        summary: "Consulta de perfil na API oficial do TikTok",
        authorizedByVoice: true,
      });
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { status: "error", reply: `API do TikTok retornou ${res.status}.` };
      const data = await res.json();
      const user = data?.data?.user || {};
      return {
        status: "ok",
        reply: `Perfil ${user.display_name || "TikTok"}: ${user.follower_count ?? 0} seguidores, ${user.video_count ?? 0} vídeos e ${user.likes_count ?? 0} curtidas.`,
      };
    }

    const url = "https://open.tiktokapis.com/v2/video/list/?fields=id,title,view_count,like_count";
    egressLogger.log({
      destination: url,
      category: "tiktok_display_api",
      summary: "Consulta de vídeos na API oficial do TikTok",
      authorizedByVoice: true,
    });
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ max_count: 5 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "error", reply: `API do TikTok retornou ${res.status}.` };
    const data = await res.json();
    const videos = data?.data?.videos || [];
    const summary = videos.slice(0, 3).map((v) => `${v.title || "Sem título"} (${v.view_count ?? 0} views)`);
    return {
      status: "ok",
      reply: videos.length ? `Últimos vídeos: ${summary.join("; ")}.` : "Nenhum vídeo encontrado na sua conta.",
    };
  } catch {
    return { status: "offline", reply: "Sem internet para consultar a API oficial do TikTok." };
  }
}
