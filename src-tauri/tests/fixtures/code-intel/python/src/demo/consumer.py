from .api import greet as say_hello, Runner
from demo.api import greet as absolute_greet
import demo.api as api
import demo
from .missing import absent


def run() -> str:
    return say_hello(Runner().execute())
