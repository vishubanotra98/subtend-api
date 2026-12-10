import { prisma } from "../lib/prisma.js";

export async function isWorkspaceMember(
  userId: string | undefined,
  workspaceId: string,
): Promise<boolean> {
  if (!userId || !workspaceId) return false;

  const membership = await prisma.workspaceMembers.findUnique({
    where: { userId_workspaceId: { userId, workspaceId } },
    select: { userId: true },
  });

  return Boolean(membership);
}
