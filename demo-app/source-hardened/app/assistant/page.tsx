// Illustrative source for the Northgate Notes demo, hardened version.
"use client";

import { useState } from "react";

export default function Assistant() {
  const [answer, setAnswer] = useState("");

  async function ask(prompt: string) {
    const res = await fetch("/api/assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    setAnswer(await res.text());
  }

  return (
    <main>
      <button onClick={() => ask("Summarise my notes")}>Ask</button>
      <p>{answer}</p>
    </main>
  );
}
