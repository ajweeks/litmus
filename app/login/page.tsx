import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { accessConfig, safeNext } from "@/lib/access";
import { LoginForm } from "@/components/LoginForm";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in to litmus" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  const to = safeNext(Array.isArray(next) ? next[0] : next);
  const cfg = accessConfig();
  if (!cfg.gated) redirect(to);
  return <LoginForm siteKey={cfg.captchaSiteKey} password={cfg.password} next={to} />;
}
