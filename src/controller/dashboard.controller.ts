import { NextFunction, Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { prisma } from "../lib/prisma.js";
import dayjs from "dayjs";
import { attentionCalculation } from "../helpers/attention.helper.js";

export const dashboardAttentionController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { workspaceId } = req.params;
    const userId = req.userId;

    if (typeof workspaceId !== "string" || !workspaceId) {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_WORKSPACE_ID",
        message: "Invalid Workspace id.",
      });
    }

    if (!userId) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "UNAUTHORIZED",
        message: "Authentication is required.",
      });
    }

    const workspace = await prisma.workspace.findUnique({
      where: {
        id: workspaceId,
      },
      include: {
        statuses: true,
        members: {
          where: {
            userId,
          },
          select: {
            userId: true,
            role: true,
          },
        },
      },
    });

    if (!workspace) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace does not exist.",
      });
    }

    const membership = workspace.members[0];

    if (!membership) {
      return res.status(403).json({
        success: false,
        status: 403,
        code: "WORKSPACE_ACCESS_DENIED",
        message: "You do not have access to this workspace.",
      });
    }

    const isAdmin = membership.role === "ADMIN";

    const issues = await prisma.issue.findMany({
      where: {
        deletedAt: null,
        project: {
          team: {
            workspaceId,
            deletedAt: null,
          },
          deletedAt: null,
        },

        ...(isAdmin
          ? {}
          : {
              assigneeId: userId,
            }),
      },

      select: {
        id: true,
        title: true,
        statusId: true,
        priority: true,
        targetDate: true,
        updatedAt: true,
        blockedAt: true,
        assigneeId: true,

        assignee: {
          select: {
            id: true,
            name: true,
            firstName: true,
            lastName: true,
          },
        },

        project: {
          select: {
            id: true,
            name: true,

            team: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    const attentionIssues = attentionCalculation({
      issues,
      statusList: workspace.statuses,
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "ATTENTION_FETCHED",
      message: "Attention issues fetched successfully.",
      data: {
        attentionIssues,
      },
    });
  },
);

export const getCompletedTasksCount = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { statusId, workspaceId } = req.query;

    if (typeof statusId !== "string" || typeof workspaceId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "MISSING_FIELDS",
        message: "statusId and workspaceId are required",
      });
    }

    const startDate = dayjs().subtract(6, "day").startOf("day").toDate();

    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId, deletedAt: null },
      select: {
        id: true,
        members: { where: { userId: req.userId }, select: { userId: true } },
      },
    });

    if (!workspace) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace does not exist.",
      });
    }
    if (!workspace.members.length) {
      return res.status(403).json({
        success: false,
        status: 403,
        code: "WORKSPACE_ACCESS_DENIED",
        message: "You do not have access to this workspace.",
      });
    }

    const completionActivities = await prisma.activity.findMany({
      where: {
        workspaceId,
        action: "STATUS_CHANGED",
        created_at: { gte: startDate },
      },
      select: { created_at: true, afterState: true },
    });

    const last7Days = Array.from({ length: 7 }).map((_, i) => {
      const date = dayjs().subtract(6 - i, "day");
      return {
        day: date.format("ddd"),
        date: date.format("YYYY-MM-DD"),
        count: 0,
      };
    });

    completionActivities.forEach((activity) => {
      const newStatus = activity.afterState as {
        status?: { id?: string };
      } | null;
      if (newStatus?.status?.id !== statusId) return;
      const activityDate = dayjs(activity.created_at).format("YYYY-MM-DD");
      const dayIndex = last7Days.findIndex((d) => d.date === activityDate);
      if (dayIndex !== -1) {
        last7Days[dayIndex].count += 1;
      }
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "COMPLETED_TASKS_FETCHED",
      message: "Completed tasks count fetched successfully.",
      data: { completedTasks: last7Days },
    });
  },
);

export const fetchActivityController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const workspaceId = req.params.workspaceId as string;

    if (!workspaceId) {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "MISSING_FIELDS",
        message: "workspaceId is required",
      });
    }

    const membership = await prisma.workspaceMembers.findUnique({
      where: {
        userId_workspaceId: { userId: req.userId!, workspaceId },
      },
      select: { userId: true },
    });

    if (!membership) {
      return res.status(403).json({
        success: false,
        status: 403,
        code: "WORKSPACE_ACCESS_DENIED",
        message: "You do not have access to this workspace.",
      });
    }

    const activities = await prisma.activity.findMany({
      where: { workspaceId },
      orderBy: { created_at: "desc" },
      take: 50,
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "ACTIVITIES_FETCHED",
      message: "Activities fetched successfully.",
      data: { activities },
    });
  },
);

export const dashboardCountController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const workspaceId = req.params.workspaceId as string;

    if (!workspaceId) {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "MISSING_FIELDS",
        message: "workspaceId is required",
      });
    }

    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId, deletedAt: null },
      include: {
        statuses: true,
      },
    });

    if (!workspace) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace with this does not exist.",
      });
    }

    const membership = await prisma.workspaceMembers.findUnique({
      where: {
        userId_workspaceId: { userId: req.userId!, workspaceId },
      },
      select: { userId: true },
    });
    if (!membership) {
      return res.status(403).json({
        success: false,
        status: 403,
        code: "WORKSPACE_ACCESS_DENIED",
        message: "You do not have access to this workspace.",
      });
    }

    const statusList = workspace.statuses;
    const teamCount = await prisma.team.count({
      where: { workspaceId, deletedAt: null },
    });
    const projectCount = await prisma.project.count({
      where: {
        team: { workspace: { id: workspaceId, deletedAt: null } },
        deletedAt: null,
      },
    });

    const memberCount = await prisma.workspaceMembers.count({
      where: { workspaceId },
    });

    const statusCount = await prisma.issue.groupBy({
      by: ["statusId"],
      where: {
        deletedAt: null,
        project: {
          is: {
            deletedAt: null,
            team: {
              is: { workspaceId, deletedAt: null },
            },
          },
        },
      },
      _count: {
        id: true,
      },
    });

    const statusWiseCount = statusList.map((status: any) => ({
      id: status.id,
      name: status.name,
      color: status.color,
      isBlocked: status?.isBlocked,
      isCancelled: status?.isCancelled,
      isCompleted: status?.isCompleted,
      isDefault: status?.isDefault,
      isInProgress: status?.isInProgress,
      isInReview: status?.isInReview,
      isInitial: status?.isInitial,

      count:
        statusCount?.find((item) => item.statusId === status.id)?._count.id ??
        0,
    }));

    const count = {
      teamCount,
      projectCount,
      memberCount,
      statusCount: statusWiseCount,
    };

    return res.status(200).json({
      success: true,
      status: 200,
      code: "ACTIVITIES_FETCHED",
      message: "Activities fetched successfully.",
      data: count,
    });
  },
);
