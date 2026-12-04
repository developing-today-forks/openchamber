export const LEAD_COMPACTION_HOOK = `
    const LEAD_CALLBACK_MAX_BYTES = 64 * 1024
    const readLeadCallbackJson = async (response) => {
      const declared = Number(response.headers.get("content-length"))
      if (Number.isFinite(declared) && declared > LEAD_CALLBACK_MAX_BYTES) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const reader = response.body?.getReader()
      if (!reader) return null
      const chunks = []
      let size = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > LEAD_CALLBACK_MAX_BYTES) {
          await reader.cancel().catch(() => {})
          return null
        }
        chunks.push(value)
      }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      try {
        return JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        return null
      }
    }
    await ctx.session.hook("compaction", async (draft) => {
      if (draft.result) return
      const connection = resolveConnection()
      if (!connection || (connection.tools && !connection.tools.control)) return
      try {
        const response = await fetch(connection.url + "/lead-compaction", {
          method: "POST",
          headers: { authorization: "Bearer " + connection.token, "content-type": "application/json" },
          body: JSON.stringify({ sessionID: draft.sessionID }),
          signal: AbortSignal.timeout(10000),
        })
        const body = await readLeadCallbackJson(response).catch(() => null)
        if (response.ok && typeof body?.summary === "string" && body.summary) draft.result = { summary: body.summary }
      } catch {}
    })`;

export const refusalThrownInScript = `        const refusedInScript = (payload) => {
          if (context.codemode !== true || payload.ok !== false || !["lead.brief", "lead.digest", "brief", "digest"].includes(payload.action)) return null
          throw Object.assign(new Error(payload.action + " was refused: " + (payload.error?.message ?? "unknown error")), { refusedInScript: true })
        }
`;

export const undeclaredOnlyForLead = (declared: string[]) => `        const declaredNames = new Set(${JSON.stringify(declared)})
        const refusesUndeclared = ["lead.brief", "lead.digest", "brief", "digest"].includes(args.action)
        for (const [key, value] of Object.entries(parameters ?? {})) {
          if (key === "action" || declaredNames.has(key)) continue
          const empty = value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0)
          if (refusesUndeclared && !empty) continue
          if (Object.hasOwn(flattened, key)) args[key] = flattened[key]
          else delete args[key]
        }
`;
