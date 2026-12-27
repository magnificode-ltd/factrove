import type { ProjectDto } from "@factrove/contracts";

export function projectRepositoryLabel(
  project: Pick<ProjectDto, "repositoryProviderDomain" | "repositoryId">
): string | null {
  if (!project.repositoryProviderDomain || !project.repositoryId) {
    return null;
  }
  return `${project.repositoryProviderDomain} · ${project.repositoryId}`;
}

export function projectOptionLabel(project: ProjectDto): string {
  const repository = projectRepositoryLabel(project);
  return repository ? `${project.name} (${repository})` : project.name;
}

export function projectNameFor(
  projects: readonly ProjectDto[],
  projectId: string | null | undefined
): string | null {
  if (!projectId) {
    return null;
  }
  return projects.find((project) => project.id === projectId)?.name ?? null;
}
