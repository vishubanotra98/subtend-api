export const attentionCalculation = (issueData: any) => {
  const issueList = issueData?.issues ?? [];
  const statusList = issueData?.statusList ?? [];

  const blockedId = statusList?.find((status: any) => status?.isBlocked)?.id;

  const todoId = statusList?.find((status: any) => status?.isInitial)?.id;

  const inProgressId = statusList?.find(
    (status: any) => status?.isInProgress,
  )?.id;

  const arr: any[] = [];

  if (!issueList.length) {
    return arr;
  }

  const currentTime = Date.now();

  const ONE_DAY = 24 * 60 * 60 * 1000;
  const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

  const calculateSignals = (issue: any, baseScore = 0) => {
    let score = baseScore;

    const attentionReason: Record<string, any> = {};

    if (issue?.priority === "URGENT") {
      score += 30;
      attentionReason.priority = "URGENT";
    } else if (issue?.priority === "HIGH") {
      score += 15;
      attentionReason.priority = "HIGH";
    }

    if (issue?.targetDate) {
      const targetDateMs = new Date(issue.targetDate).getTime();
      const overdueMs = currentTime - targetDateMs;

      if (!Number.isFinite(targetDateMs)) {
      } else if (overdueMs > SEVEN_DAYS) {
        score += 30;
        attentionReason.checkDue = { overdue: "OVERDUE", by: "7 days" };
      } else if (overdueMs > THREE_DAYS) {
        score += 20;
        attentionReason.checkDue = { overdue: "OVERDUE", by: "3 days" };
      } else if (overdueMs > ONE_DAY) {
        score += 10;
        attentionReason.checkDue = { overdue: "OVERDUE", by: "1 day" };
      } else if (overdueMs >= 0) {
        score += 10;
        attentionReason.checkDue = { overdue: "OVERDUE", by: "today" };
      } else if (targetDateMs - currentTime <= THREE_DAYS) {
        score += 10;
        attentionReason.checkDue = { dueDay: "DUE_DAY", by: "3 days" };
      }
    }

    if (issue?.updatedAt) {
      const updatedAtMs = new Date(issue.updatedAt).getTime();
      const staleMs = currentTime - updatedAtMs;

      if (staleMs > THREE_DAYS) {
        score += 10;
        attentionReason.checkStale = { stale: "STALE", by: "3 days" };
      }
    }

    if (!issue?.assigneeId) {
      score += 10;
      attentionReason.unassigned = "UNASSIGNED";
    }

    return {
      score,
      attentionReason,
    };
  };

  for (const issue of issueList) {
    if (issue?.statusId === blockedId && blockedId) {
      const { score, attentionReason } = calculateSignals(issue, 40);

      arr.push({
        issue,
        score,
        attentionReason: {
          status: "BLOCKED",
          ...attentionReason,
        },
      });

      continue;
    }

    if (issue?.statusId === todoId && todoId) {
      const { score, attentionReason } = calculateSignals(issue);

      if (score > 0) {
        arr.push({
          issue,
          score,
          attentionReason,
        });
      }

      continue;
    }

    if (issue?.statusId === inProgressId && inProgressId) {
      const { score, attentionReason } = calculateSignals(issue);

      if (score > 0) {
        arr.push({
          issue,
          score,
          attentionReason,
        });
      }
    }
  }

  return arr.sort((a, b) => b.score - a.score);
};
