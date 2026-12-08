import { RequestError } from '@octokit/request-error';

export default defineEventHandler(async (event) => {
  const cookies = parseCookies(event);
  const octokit = useGithub(event);
  const { repoFullName, keyStore, cloudStorage, flavor, variant, aapsRef } = await readBody<{
    repoFullName: string;
    keyStore: {
      content: string;
      password: string;
      keyAlias: string;
      keyPassword: string;
    };
    cloudStorage: 'google-drive' | 'dropbox' | 'github-artifact';
    flavor: 'app' | 'wear';
    variant?: 'full' | 'aapsclient' | 'aapsclient2' | 'aapsclient3';
    aapsRef?: string;
  }>(event);

  const ref = aapsRef?.trim() || 'master';
  if (!/^[\w./-]{1,100}$/.test(ref)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid AndroidAPS version' });
  }

  const buildVariant = variant || 'full';
  if (!['full', 'aapsclient', 'aapsclient2', 'aapsclient3'].includes(buildVariant)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid variant' });
  }
  if (flavor === 'wear' && buildVariant !== 'full') {
    throw createError({ statusCode: 400, statusMessage: 'The watch app can only be built as AAPS' });
  }

  try {
    const [owner, repo] = repoFullName.split('/');

    const workflows = await octokit.actions.listRepoWorkflows({
      owner,
      repo,
    });

    const workflowExists = workflows.data.workflows.some((workflow) => workflow.path === '.github/workflows/build.yml');
    if (!workflowExists) {
      throw createError({
        statusCode: 404,
        statusMessage: 'GitHub Actions disabled',
      });
    }

    // Try to enable the workflow if it's not already enabled
    const enableWorkflow = await octokit.actions.enableWorkflow({
      owner,
      repo,
      workflow_id: 'build.yml',
    });
    if (enableWorkflow.status !== 204) {
      throw createError({
        statusCode: enableWorkflow.status,
        statusMessage: 'Failed to enable workflow',
      });
    }

    const response = await octokit.actions.createWorkflowDispatch({
      owner,
      repo,
      workflow_id: 'build.yml',
      ref: 'main',
      inputs: {
        repo: 'nightscout/AndroidAPS',
        ref,
        keyStoreContent: keyStore.content,
        keyStorePassword: keyStore.password,
        keyAlias: keyStore.keyAlias,
        keyPassword: keyStore.keyPassword,
        googleDriveAccessToken: cloudStorage === 'google-drive' ? cookies.google_token || '' : '',
        dropboxAccessToken: cloudStorage === 'dropbox' ? cookies.dropbox_token || '' : '',
        uploadAsArtifact: cloudStorage === 'github-artifact',
        flavor,
        // only sent for client builds, so forks with an older build.yml (without this input) keep working for full builds
        ...(buildVariant !== 'full' ? { variant: buildVariant } : {}),
      },
    });
    if (response.status !== 204) {
      throw createError({
        statusCode: response.status,
        statusMessage: 'Failed to trigger workflow',
      });
    }

    // wait a bit to ensure the workflow is registered
    await new Promise((resolve) => setTimeout(resolve, 1000 * 5));

    const created = new Date(Date.now() - 1000 * 60 * 5).toISOString().slice(0, 19) + 'Z'; // last 5 minutes

    // Check if we have a running workflow
    const runs = await octokit.actions.listWorkflowRuns({
      owner,
      repo,
      workflow_id: 'build.yml',
      created: `>${created}`,
    });
    const inProgressRuns = runs.data.workflow_runs.filter(
      (run) =>
        run.status === 'in_progress' ||
        run.status === 'queued' ||
        run.status === 'pending' ||
        run.status === 'waiting' ||
        run.status === 'requested',
    );
    if (inProgressRuns.length === 0) {
      throw createError({
        statusCode: 404,
        statusMessage: 'No queued or running workflow found',
      });
    }

    return { success: true, workflowRunId: inProgressRuns[0].id };
  } catch (error) {
    // check-fork already made sure the build.yml exists, so a 404 here means actions are not enabled on the fork yet
    if (error instanceof RequestError && error.status === 404) {
      throw createError({ statusCode: 404, statusMessage: 'GitHub Actions disabled' });
    }
    handleGithubError(event, error, 'Failed to trigger workflow');
  }
});
