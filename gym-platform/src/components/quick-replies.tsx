"use client";
/** Buttons that drop a saved reply into a message box, ready to edit before sending. */
export function QuickReplies({ target, replies }: { target: string; replies: { name: string; body: string }[] }) {
  if (!replies.length) return null;
  const put = (text: string) => {
    const box = document.getElementById(target) as HTMLTextAreaElement | null;
    if (!box) return;
    box.value = text;
    box.focus();
    box.setSelectionRange(text.length, text.length);
  };
  return (
    <div className="flex flex-wrap gap-1" aria-label="Saved replies">
      {replies.map((r) => (
        <button key={r.name} type="button" onClick={() => put(r.body)} className="rounded-full border border-line px-2.5 py-1 text-xs hover:bg-raised">{r.name}</button>
      ))}
    </div>
  );
}
