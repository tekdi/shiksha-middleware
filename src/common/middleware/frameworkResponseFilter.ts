// Hides the "Employee Training" sub domain from the framework read response
// for every tenant except the allowed one.
export const FRAMEWORK_READ_ROUTE = '/api/framework/v1/read/:identifier';
export const EMPLOYEE_TRAINING_ALLOWED_TENANT_ID =
  '914ca990-9b45-4385-a06b-05054f35d0b9';
export const HIDDEN_TERM_IDENTIFIER = 'pos-framework_subdomain_employeetraining';

export function shouldHideEmployeeTraining(tenantId?: string): boolean {
  return (
    (tenantId || '').trim().toLowerCase() !==
    EMPLOYEE_TRAINING_ALLOWED_TENANT_ID
  );
}

// Removes the term itself (with the associations nested inside it) and every
// association entry in other terms that points to it.
export function removeHiddenTerm(data: any): any {
  if (Array.isArray(data)) {
    return data
      .filter((item) => item?.identifier !== HIDDEN_TERM_IDENTIFIER)
      .map(removeHiddenTerm);
  }
  if (data && typeof data === 'object') {
    for (const key of Object.keys(data)) {
      data[key] = removeHiddenTerm(data[key]);
    }
  }
  return data;
}
