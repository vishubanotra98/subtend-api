import { NextFunction, Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { prisma } from "../lib/prisma.js";
import { getValidAccessToken } from "../utils/getValidAccessToken.js";
import { BASE_URL_API } from "../constants/constant.js";

const GITHUB_API_VERSION = "2026-03-10";
const REQUIRED_WEBHOOK_EVENTS = ["push", "pull_request"];

type GitHubHook = {
  id?: number | string;
  active?: boolean;
  events?: string[];
  config?: { url?: string };
};
type GitHubResponse = Awaited<ReturnType<typeof fetch>>;

type WebhookResult =
  | { ok: true; hook: GitHubHook }
  | { ok: false; status: number; message: string; requestId: string | null };

const readJson = (response: GitHubResponse) =>
  response.json().catch(() => null);

const getWebhookUrl = () => {
  const apiUrl = new URL(BASE_URL_API || "");
  if (
    apiUrl.pathname !== "/" ||
    apiUrl.search ||
    apiUrl.hash ||
    (process.env.NODE_ENV === "production" && apiUrl.protocol !== "https:")
  ) {
    throw new Error("BASE_URL_API must be an HTTPS API origin.");
  }
  return new URL("/api/v1/subtend/webhook", apiUrl).toString();
};

const describeWebhookFailure = (
  response: GitHubResponse,
  data: any,
): WebhookResult => {
  const errors = Array.isArray(data?.errors)
    ? data.errors
        .map((item: any) =>
          typeof item === "string"
            ? item
            : item?.message ||
              [item?.resource, item?.field, item?.code]
                .filter(Boolean)
                .join(" "),
        )
        .filter(Boolean)
        .join("; ")
    : "";
  const githubMessage = data?.message || "GitHub rejected the webhook request.";
  const hint =
    response.status === 403
      ? " Check repository admin access and organization OAuth restrictions."
      : response.status === 404
        ? " GitHub could not access this repository with the connected account."
        : response.status === 422
          ? " Check the webhook URL and existing repository hooks."
          : "";

  return {
    ok: false,
    status: response.status,
    message:
      `GitHub rejected webhook setup (${response.status}): ${githubMessage}.` +
      `${errors ? ` ${errors}` : ""}${hint}`,
    requestId: response.headers.get("x-github-request-id"),
  };
};

const ensureGitHubWebhook = async (
  ownerName: string,
  repoName: string,
  webhookUrl: string,
  accessToken: string,
): Promise<WebhookResult> => {
  const hooksUrl =
    `https://api.github.com/repos/${encodeURIComponent(ownerName)}/` +
    `${encodeURIComponent(repoName)}/hooks`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "Content-Type": "application/json",
  };
  const createResponse = await fetch(hooksUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "web",
      active: true,
      events: REQUIRED_WEBHOOK_EVENTS,
      config: { url: webhookUrl, content_type: "json", insecure_ssl: "0" },
    }),
  });
  const createData = await readJson(createResponse);

  if (createResponse.ok) {
    return createData?.id != null
      ? { ok: true, hook: createData }
      : {
          ok: false,
          status: 502,
          message: "GitHub created the webhook but returned no webhook ID.",
          requestId: createResponse.headers.get("x-github-request-id"),
        };
  }

  const duplicateHook =
    createResponse.status === 422 &&
    /hook already exists/i.test(
      `${createData?.message ?? ""} ${JSON.stringify(createData?.errors ?? "")}`,
    );
  if (!duplicateHook) {
    return describeWebhookFailure(createResponse, createData);
  }

  const listResponse = await fetch(`${hooksUrl}?per_page=100`, { headers });
  if (!listResponse.ok) {
    return describeWebhookFailure(createResponse, createData);
  }

  const hooks = await readJson(listResponse);
  const existingHook: GitHubHook | undefined = Array.isArray(hooks)
    ? hooks.find((hook: GitHubHook) => hook.config?.url === webhookUrl)
    : undefined;
  if (!existingHook?.id) {
    return describeWebhookFailure(createResponse, createData);
  }

  const missingEvents = REQUIRED_WEBHOOK_EVENTS.filter(
    (event) => !existingHook.events?.includes(event),
  );
  if (!existingHook.active || missingEvents.length > 0) {
    const updateResponse = await fetch(`${hooksUrl}/${existingHook.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        active: true,
        ...(missingEvents.length > 0 ? { add_events: missingEvents } : {}),
      }),
    });
    const updatedHook = await readJson(updateResponse);
    if (!updateResponse.ok) {
      return describeWebhookFailure(updateResponse, updatedHook);
    }
    return { ok: true, hook: updatedHook ?? existingHook };
  }

  return { ok: true, hook: existingHook };
};

export const fetchProjectRepoController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { projectId } = req.params;

    if (!projectId || typeof projectId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_PROJECT_ID",
        message: "A valid project ID is required.",
        data: null,
      });
    }

    const project = await prisma.project.findUnique({
      where: {
        id: projectId,
      },
      select: {
        id: true,
      },
    });

    if (!project) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "PROJECT_NOT_FOUND",
        message: "Project not found.",
        data: null,
      });
    }

    const projectRepos = await prisma.projectRepo.findMany({
      where: {
        projectId,
      },
      select: {
        id: true,
        projectId: true,
        githubIntegrationId: true,
        repoFullName: true,
        repoId: true,
        webhookId: true,
      },
      orderBy: {
        id: "asc",
      },
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "PROJECT_REPOSITORIES_FETCHED",
      message: "Project repositories fetched successfully.",
      data: {
        repositories: projectRepos,
      },
    });
  },
);

export const connectProjectRepoController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { workspaceId, projectId } = req.params;
    const { repoId, repoFullName, ownerName, repoName } = req.body;

    if (!workspaceId || typeof workspaceId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_WORKSPACE_ID",
        message: "A valid workspace ID is required.",
        data: null,
      });
    }

    if (!projectId || typeof projectId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_PROJECT_ID",
        message: "A valid project ID is required.",
        data: null,
      });
    }

    if (!repoId || typeof repoId !== "number") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_REPOSITORY_ID",
        message: "A valid repository ID is required.",
        data: null,
      });
    }

    if (
      typeof repoFullName !== "string" ||
      typeof repoName !== "string" ||
      !repoFullName.trim() ||
      !repoName.trim()
    ) {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_REPOSITORY_NAME",
        message: "A valid repository name is required.",
        data: null,
      });
    }

    if (!ownerName || typeof ownerName !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_OWNER",
        message: "A valid owner name is required.",
        data: null,
      });
    }

    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        team: {
          workspaceId,
          deletedAt: null,
        },
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });

    if (!project) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "PROJECT_NOT_FOUND",
        message: "Project not found in this workspace.",
        data: null,
      });
    }

    const githubIntegration = await prisma.githubIntegration.findUnique({
      where: {
        workspaceId,
      },
      select: {
        id: true,
      },
    });

    if (!githubIntegration) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "GITHUB_NOT_CONNECTED",
        message: "GitHub is not connected to this workspace.",
        data: null,
      });
    }

    const existingProjectRepo = await prisma.projectRepo.findFirst({
      where: {
        projectId,
        repoId,
      },
    });

    if (existingProjectRepo) {
      return res.status(409).json({
        success: false,
        status: 409,
        code: "REPOSITORY_ALREADY_CONNECTED",
        message: "This repository is already connected to the project.",
        data: null,
      });
    }

    const existingRepo = await prisma.projectRepo.findUnique({
      where: {
        repoId,
      },
      select: {
        id: true,
        projectId: true,
      },
    });

    if (existingRepo) {
      return res.status(409).json({
        success: false,
        status: 409,
        code: "REPOSITORY_ALREADY_ASSIGNED",
        message: "This repository is already connected to another project.",
        data: null,
      });
    }

    const accessToken = await getValidAccessToken(workspaceId);

    let webhookUrl: string;
    try {
      webhookUrl = getWebhookUrl();
    } catch (error) {
      console.error("Invalid GitHub webhook base URL configuration:", error);
      return res.status(500).json({
        success: false,
        status: 500,
        code: "GITHUB_WEBHOOK_URL_MISCONFIGURED",
        message:
          "The GitHub webhook URL is not configured as an HTTPS API origin.",
        data: null,
      });
    }

    const webhookResult = await ensureGitHubWebhook(
      ownerName,
      repoName,
      webhookUrl,
      accessToken,
    );

    if (webhookResult.ok === false) {
      console.error("GitHub webhook setup rejected", {
        repository: repoFullName,
        status: webhookResult.status,
        requestId: webhookResult.requestId,
        message: webhookResult.message,
      });
      return res.status(webhookResult.status).json({
        success: false,
        status: webhookResult.status,
        code: "GITHUB_WEBHOOK_CREATION_FAILED",
        message: webhookResult.message,
        data: {
          githubStatus: webhookResult.status,
          githubRequestId: webhookResult.requestId,
        },
      });
    }

    if (webhookResult.hook.id == null) {
      return res.status(502).json({
        success: false,
        status: 502,
        code: "GITHUB_WEBHOOK_ID_MISSING",
        message: "GitHub did not return a webhook ID for this repository.",
        data: null,
      });
    }

    const projectRepo = await prisma.projectRepo.create({
      data: {
        projectId,
        githubIntegrationId: githubIntegration.id,
        repoFullName,
        repoId,
        webhookId: String(webhookResult.hook.id),
      },
    });

    return res.status(201).json({
      success: true,
      status: 201,
      code: "PROJECT_REPOSITORY_CONNECTED",
      message: "GitHub repository connected successfully.",
      data: {
        repository: projectRepo,
      },
    });
  },
);

export const getGithubReposController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { workspaceId } = req.params;

    if (!workspaceId || typeof workspaceId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_WORKSPACE_ID",
        message: "A valid workspace ID is required.",
        data: null,
      });
    }

    const integration = await prisma.githubIntegration.findFirst({
      where: {
        workspaceId,
      },
    });

    if (!integration) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "GITHUB_NOT_CONNECTED",
        message: "GitHub is not connected to this workspace.",
        data: null,
      });
    }

    const accessToken = await getValidAccessToken(workspaceId);

    const response = await fetch(
      "https://api.github.com/user/repos?per_page=100&sort=updated",
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github+json",
        },
      },
    );

    if (!response.ok) {
      return res.status(502).json({
        success: false,
        status: 502,
        code: "GITHUB_FETCH_FAILED",
        message: "Failed to fetch repositories from GitHub.",
        data: null,
      });
    }

    const repos = await response.json();

    const repoList = repos?.map((repo: any) => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      private: repo.private,
      user_name: repo.owner.login,
      default_branch: repo.default_branch,
    }));

    return res.status(200).json({
      success: true,
      status: 200,
      code: "GITHUB_REPOSITORIES_FETCHED",
      message: "GitHub repositories fetched successfully.",
      data: {
        repositories: repoList,
      },
    });
  },
);

export const gitWebhookController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const event = req.headers["x-github-event"];
    const payload = req.body;

    if (!event || typeof event !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_GITHUB_EVENT",
        message: "GitHub event header is missing.",
        data: null,
      });
    }

    const repoId = Number(payload?.repository?.id);

    if (!Number.isInteger(repoId)) {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_REPOSITORY_ID",
        message: "A valid GitHub repository ID is required.",
        data: null,
      });
    }

    const projectRepo = await prisma.projectRepo.findUnique({
      where: {
        repoId,
      },
      select: {
        projectId: true,
      },
    });

    if (!projectRepo) {
      return res.status(200).json({
        success: true,
        status: 200,
        code: "REPOSITORY_NOT_CONNECTED",
        message: "Repository is not connected to Subtend.",
        data: null,
      });
    }

    const project = await prisma.project.findUnique({
      where: {
        id: projectRepo?.projectId,
      },
      select: {
        id: true,
        team: {
          select: {
            workspaceId: true,
          },
        },
      },
    });

    if (!project?.team?.workspaceId) {
      return res.status(200).json({
        success: true,
        status: 200,
        code: "PROJECT_NOT_FOUND",
        message: "Project associated with repository was not found.",
        data: null,
      });
    }

    const workspaceId = project.team.workspaceId;

    if (event === "push") {
      if (payload.ref !== "refs/heads/main") {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "PUSH_IGNORED",
          message: "Push was not made to the main branch.",
          data: null,
        });
      }

      const commits = payload?.commits;

      if (!Array.isArray(commits) || commits.length === 0) {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "NO_COMMITS",
          message: "No commits found in push.",
          data: null,
        });
      }

      for (const commit of commits) {
        if (!commit?.id || typeof commit.message !== "string") {
          continue;
        }

        const ticketNumber = commit.message.match(
          /\b[A-Z][A-Z0-9]*-(\d+)\b/,
        )[0];

        if (!ticketNumber) {
          continue;
        }

        const issue = await prisma.issue.findFirst({
          where: {
            ticket_num: ticketNumber,
            project: {
              team: {
                workspaceId,
              },
            },
            deletedAt: null,
          },
          select: {
            id: true,
          },
        });

        if (!issue) {
          continue;
        }

        const existingHistory = await prisma.gitHistory.findFirst({
          where: {
            repoId,
            issueId: issue.id,
            type: "PUSH",
            pushHead: commit.id,
          },
          select: {
            id: true,
          },
        });

        if (existingHistory) {
          continue;
        }

        await prisma.gitHistory.create({
          data: {
            projectId: project.id,
            issueId: issue.id,
            ticketNumber,
            repoId,

            type: "PUSH",

            head: payload.after ?? null,
            base: payload.before ?? null,

            pushHead: commit.id,

            pushedAt: commit.timestamp
              ? new Date(commit.timestamp)
              : new Date(),

            commits: commit,
          },
        });
      }

      return res.status(200).json({
        success: true,
        status: 200,
        code: "PUSH_PROCESSED",
        message: "GitHub push processed successfully.",
        data: null,
      });
    }

    if (event === "pull_request") {
      const pullRequest = payload.pull_request;

      if (!pullRequest) {
        return res.status(400).json({
          success: false,
          status: 400,
          code: "INVALID_PULL_REQUEST",
          message: "Pull request data is missing.",
          data: null,
        });
      }

      if (
        payload.action !== "closed" ||
        pullRequest.merged !== true ||
        pullRequest.base?.ref !== "main"
      ) {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "PULL_REQUEST_IGNORED",
          message: "Pull request is not a merged PR into main.",
          data: null,
        });
      }

      const ticketNumber = pullRequest.title?.match(
        /\b[A-Z][A-Z0-9]*-(\d+)\b/,
      )[0];

      if (!ticketNumber) {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "TICKET_REFERENCE_NOT_FOUND",
          message: "No Subtend ticket reference found in pull request.",
          data: null,
        });
      }

      const issue = await prisma.issue.findFirst({
        where: {
          ticket_num: ticketNumber,
          project: {
            team: {
              workspaceId,
            },
          },
          deletedAt: null,
        },
        select: {
          id: true,
        },
      });

      if (!issue) {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "ISSUE_NOT_FOUND",
          message: "Referenced Subtend issue was not found.",
          data: null,
        });
      }

      const existingHistory = await prisma.gitHistory.findFirst({
        where: {
          repoId,
          pullReqId: String(pullRequest.id),
          type: "PULL_REQUEST",
        },
        select: {
          id: true,
        },
      });

      if (existingHistory) {
        return res.status(200).json({
          success: true,
          status: 200,
          code: "PULL_REQUEST_ALREADY_RECORDED",
          message: "Pull request history already exists.",
          data: null,
        });
      }

      await prisma.gitHistory.create({
        data: {
          projectId: project.id,
          issueId: issue.id,
          ticketNumber,
          repoId,

          type: "PULL_REQUEST",

          pullReqId: String(pullRequest.id),

          title: pullRequest.title ?? null,

          closedAt: pullRequest.closed_at
            ? new Date(pullRequest.closed_at)
            : null,

          head: pullRequest.head?.ref ?? null,

          base: pullRequest.base?.ref ?? null,
        },
      });

      return res.status(200).json({
        success: true,
        status: 200,
        code: "PULL_REQUEST_PROCESSED",
        message: "Merged pull request processed successfully.",
        data: null,
      });
    }

    return res.status(200).json({
      success: true,
      status: 200,
      code: "GITHUB_EVENT_IGNORED",
      message: `GitHub event "${event}" is not handled.`,
      data: null,
    });
  },
);

export const issueGithubHistoryController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { issueId } = req.params;

    if (!issueId || typeof issueId !== "string") {
      return res.status(400).json({
        success: false,
        status: 400,
        code: "INVALID_ISSUE_ID",
        message: "A valid issue ID is required.",
        data: null,
      });
    }

    const issue = await prisma.issue.findUnique({
      where: {
        id: issueId,
      },
      select: {
        id: true,
      },
    });

    if (!issue) {
      return res.status(404).json({
        success: false,
        status: 404,
        code: "ISSUE_NOT_FOUND",
        message: "Issue not found.",
        data: null,
      });
    }

    const gitHistories = await prisma.gitHistory.findMany({
      where: {
        issueId,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "GITHUB_HISTORY_FETCHED",
      message: "GitHub history fetched successfully.",
      data: {
        histories: gitHistories,
      },
    });
  },
);
