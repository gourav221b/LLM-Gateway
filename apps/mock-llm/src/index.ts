import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";

const app = Fastify({ logger: true });

interface ChatCompletionBody {
  model: string;
  messages: { role: string; content: string }[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
}

function fakeReplyText(body: ChatCompletionBody): string {
  const lastMessage = body.messages.at(-1);
  return `mock reply to: ${lastMessage?.content ?? ""}`;
}

async function handleChatCompletions(
  request: FastifyRequest<{ Body: ChatCompletionBody }>,
  reply: FastifyReply,
) {
  const body = request.body;
  const injectedStatus = request.headers["x-mock-inject-status"];
  const injectedLatencyMs = Number(request.headers["x-mock-inject-latency-ms"] ?? 0);
  const dropMidStream = request.headers["x-mock-inject-drop"] === "1";

  if (injectedLatencyMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, injectedLatencyMs));
  }

  if (injectedStatus) {
    const status = Number(injectedStatus);
    if (status === 429) reply.header("retry-after", "1");
    return reply.code(status).send({ error: { message: `injected ${status}` } });
  }

  const replyText = fakeReplyText(body);
  const createdAt = Math.floor(Date.now() / 1000);
  const id = `mock-${createdAt}-${Math.random().toString(36).slice(2, 8)}`;

  if (!body.stream) {
    return reply.send({
      id,
      object: "chat.completion",
      created: createdAt,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: replyText },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: replyText.split(" ").length,
        total_tokens: 10 + replyText.split(" ").length,
      },
    });
  }

  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const words = replyText.split(" ");
  for (const [index, word] of words.entries()) {
    if (dropMidStream && index === Math.floor(words.length / 2)) {
      reply.raw.destroy();
      return;
    }
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created: createdAt,
      model: body.model,
      choices: [{ index: 0, delta: { content: `${word} ` }, finish_reason: null }],
    };
    reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const finalChunk = {
    id,
    object: "chat.completion.chunk",
    created: createdAt,
    model: body.model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  reply.raw.write(`data: ${JSON.stringify(finalChunk)}\n\n`);

  if (body.stream_options?.include_usage) {
    const completionTokens = replyText.split(" ").length;
    const usageChunk = {
      id,
      object: "chat.completion.chunk",
      created: createdAt,
      model: body.model,
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: completionTokens,
        total_tokens: 10 + completionTokens,
      },
    };
    reply.raw.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
  }

  reply.raw.write("data: [DONE]\n\n");
  reply.raw.end();
}

// Primary OpenAI-compatible path, plus aliases matching each real
// provider's path shape so the gateway's adapters can target this mock
// without any path translation during local/integration testing.
app.post<{ Body: ChatCompletionBody }>("/v1/chat/completions", handleChatCompletions);
app.post<{ Body: ChatCompletionBody }>("/openai/v1/chat/completions", handleChatCompletions);
app.post<{ Body: ChatCompletionBody }>("/api/v1/chat/completions", handleChatCompletions);

app.get("/healthz", async () => ({ status: "ok" }));

const port = Number(process.env.PORT ?? 9090);
await app.listen({ port, host: "0.0.0.0" });
