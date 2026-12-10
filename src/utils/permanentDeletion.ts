import { prisma } from "../lib/prisma.js";

export const permanentlyDeleteProject = (projectId: string) =>
  prisma.$transaction(async (tx) => {
    await tx.projectRepo.deleteMany({ where: { projectId } });
    return tx.project.delete({ where: { id: projectId } });
  });

export const permanentlyDeleteTeam = (teamId: string) =>
  prisma.$transaction(async (tx) => {
    const projects = await tx.project.findMany({
      where: { teamId },
      select: { id: true },
    });

    if (projects.length > 0) {
      await tx.projectRepo.deleteMany({
        where: { projectId: { in: projects.map((project) => project.id) } },
      });
    }

    return tx.team.delete({ where: { id: teamId } });
  });
