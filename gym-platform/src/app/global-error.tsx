"use client";

/** Last-resort error screen (when even the page frame fails). Plain styles: the app stylesheet may not have loaded. */
export default function GlobalError({ reset }: { error: Error; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ background: "#000", color: "#f5f5f5", fontFamily: "system-ui, sans-serif", textAlign: "center", padding: "4rem 1rem" }}>
        <h1>Something went wrong</h1>
        <p>Nothing was lost. Please try again.</p>
        <button onClick={reset} style={{ marginTop: 16, minHeight: 44, padding: "0 20px", borderRadius: 8, border: 0, background: "#d72f24", color: "#fff", fontWeight: 600 }}>Try again</button>
      </body>
    </html>
  );
}
