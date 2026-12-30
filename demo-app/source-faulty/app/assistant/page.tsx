// Illustrative source for the Northgate Notes demo, faulty version.
"use client";

import OpenAI from "openai";
import { useState } from "react";

const client = new OpenAI({
  apiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY,
  dangerouslyAllowBrowser: true,
});

export default function Assistant() {
  const [answer, setAnswer] = useState("");

  async function ask(prompt: string) {
    const reply = await client.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
    });
    setAnswer(reply.choices[0]?.message?.content ?? "");
  }

  return (
    <main>
      <button onClick={() => ask("Summarise my notes")}>Ask</button>
      <p>{answer}</p>
    </main>
  );
}
