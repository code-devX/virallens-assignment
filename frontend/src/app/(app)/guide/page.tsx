import type { Metadata } from "next";
import { GuideView } from "@/components/GuideView";

export const metadata: Metadata = {
  title: "Guide · Docchat",
  description: "How to add a document, ask a question, and check where the answer came from.",
};

export default function GuidePage() {
  return <GuideView />;
}
