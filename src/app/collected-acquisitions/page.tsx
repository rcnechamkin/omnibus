import { notFound, redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { prisma } from '@/lib/db';
import Review from './review';

export const dynamic = 'force-dynamic';

export default async function CollectedAcquisitionsPage() {
    if (process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') notFound();
    const session = await getServerSession(await getAuthOptions());
    const id = (session?.user as { id?: string } | undefined)?.id;
    if (!id) redirect('/login');
    const user = await prisma.user.findUnique({ where: { id }, select: { role: true, canRequest: true } });
    if (!user) redirect('/login');
    return <Review admin={user.role === 'ADMIN'} canRequest={user.role === 'ADMIN' || user.canRequest}
        publication={process.env.OMNIBUS_COLLECTED_PUBLICATION === 'on'} />;
}
