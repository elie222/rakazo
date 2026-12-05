export const SILICONFLOW_LIVE_BOT_TOOL = {
  type: "function",
  function: {
    name: "ask_bot",
    description: "把需要查询个人数据、使用工具或执行操作的请求交给当前 Rakazo 助手。",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "用户最新的任务请求，保留补充条件。" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
} as const;
