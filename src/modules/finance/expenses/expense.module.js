import expenseRoutes from "./routes/expense.routes.js";

const expenseModule = {
  path: "/expenses",
  router: expenseRoutes,
};

export default expenseModule;
