export default function Home() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4">
      <h1 className="text-2xl font-semibold">LLM Gateway</h1>
      <div className="flex gap-4">
        <a href="/admin" className="underline">
          Admin Console
        </a>
        <a href="/playground" className="underline">
          Playground
        </a>
      </div>
    </main>
  );
}
