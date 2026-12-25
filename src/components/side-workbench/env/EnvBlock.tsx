/** One duty block inside the environment panel. */

import type { ReactNode } from "react";

export type EnvBlockProps = {
  title: string;
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
};

export function EnvBlock({
  title,
  icon,
  action,
  children,
  testId,
  className = "",
}: EnvBlockProps) {
  return (
    <section
      className={"sw-env-block" + (className ? ` ${className}` : "")}
      data-testid={testId}
      aria-label={title}
    >
      <div className="sw-env-block__head">
        <span className="sw-env-block__title">
          {icon ? (
            <span className="sw-env-block__icon" aria-hidden>
              {icon}
            </span>
          ) : null}
          <span>{title}</span>
        </span>
        {action ? <span className="sw-env-block__action">{action}</span> : null}
      </div>
      <div className="sw-env-block__body">{children}</div>
    </section>
  );
}
