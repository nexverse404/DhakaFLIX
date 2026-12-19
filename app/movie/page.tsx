"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { MovieDetailsView } from "./movie-details-view";

function MoviePageContent() {
  const searchParams = useSearchParams();
  const id = searchParams?.get("id") || "";
  return <MovieDetailsView initialMovie={null} id={id} />;
}

export default function MoviePage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#0e0e0f] text-neutral-200 flex flex-col items-center justify-center gap-4 p-8">
          <Loader2 className="w-10 h-10 animate-spin text-[#e50914]" />
          <p className="text-sm text-neutral-400">Loading title details...</p>
        </div>
      }
    >
      <MoviePageContent />
    </Suspense>
  );
}
