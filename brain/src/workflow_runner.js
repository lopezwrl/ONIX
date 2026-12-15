/**
 * Concurrent Multi-Workflow Orchestrator (inspired by daglite / lightflow):
 * Runs independent low-risk actions concurrently in batches while preserving
 * sequential human-in-the-loop checkpoints for medium/high-risk actions.
 */

export async function runMultiActionWorkflow(
  steps = [],
  { executeLowRiskStep, dispatchRiskyStep } = {}
) {
  const replies = [];
  let lowBatch = [];

  const flushLowBatch = async () => {
    if (!lowBatch.length) return;
    const settled = await Promise.allSettled(lowBatch.map((step) => executeLowRiskStep(step)));
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value?.reply) {
        replies.push(item.value.reply);
      } else if (item.status === "rejected") {
        replies.push("Uma das etapas falhou ao executar.");
      }
    }
    lowBatch = [];
  };

  for (const step of steps) {
    if (step?.plugin?.risk === "low") {
      lowBatch.push(step);
    } else {
      await flushLowBatch();
      const riskyRes = await dispatchRiskyStep(step);
      return { haltedForConfirmation: true, riskyResponse: riskyRes, priorReplies: replies };
    }
  }

  await flushLowBatch();
  return { haltedForConfirmation: false, replies };
}
