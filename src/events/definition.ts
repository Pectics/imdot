import { z } from "zod";

function eventSchema(source: z.ZodObject, io: "input" | "output") {
  // MCP Events 使用协议默认方言，省略 Zod 自动添加的根级 $schema。
  const { $schema, ...schema } = z.toJSONSchema(source, { io });
  return schema;
}

export function eventDefinition(name: string, description: string, input: z.ZodObject, payload: z.ZodObject) {
  return {
    name,
    description,
    delivery: ["webhook"],
    inputSchema: eventSchema(input, "input"),
    payloadSchema: eventSchema(payload, "output"),
  };
}
