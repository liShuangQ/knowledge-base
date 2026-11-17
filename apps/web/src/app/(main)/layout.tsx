import { Nav } from "@/components/Nav";
import { requireSession } from "@/lib/auth";

export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  return (
    <>
      <Nav me={session.me} />
      <main className="main">{children}</main>
    </>
  );
}
