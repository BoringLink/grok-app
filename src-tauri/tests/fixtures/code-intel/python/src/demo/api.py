BASE_VALUE = 3
_private_value = 4


def greet(name: str) -> str:
    return f"hello {name}"


class Runner:
    def execute(self) -> str:
        return greet("runner")
