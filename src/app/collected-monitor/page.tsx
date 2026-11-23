import { redirect, notFound } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { prisma } from '@/lib/db';
import Monitor from './monitor';

export const dynamic = 'force-dynamic';
export default async function Page() {
    if (process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') notFound();
    const session = await getServerSession(await getAuthOptions());
    const id = (session?.user as { id?: string } | undefined)?.id;
    if (!id) redirect('/login');
    const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
    if (user?.role !== 'ADMIN') notFound();
    return <Monitor />;
}
